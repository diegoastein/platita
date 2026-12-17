/**
 * Platita -> planillas "Gastos extras" y "Pagos mensuales"
 *
 * Va en la planilla: Extensiones > Apps Script. Se publica como aplicación web.
 * Propiedades del script (Configuración del proyecto > Propiedades del script):
 *   PLATITA_API_KEY  apiKey del proyecto Firebase de Platita (la de index.html)
 *   EMAIL_PERMITIDO  el mail de Google con el que entrás a Platita
 *   PAGOS_ID         el id de la planilla "Pagos mensuales" (lo que va entre /d/ y /edit en su URL)
 *
 * Gastos diarios: una fila por gasto en Gastos extras, con el id de Platita en la columna G.
 * Gastos fijos: actualizan la fila que corresponde en Pagos mensuales (importe y estado del mes).
 *   La fila se reconoce por el nombre; una vez emparejada queda anotada en la columna J.
 *   Si no hay ninguna fila que coincida, se agrega una al final. Si coincide más de una,
 *   no se toca nada y vuelve en "sinEmparejar" (se resuelve anotando el nombre en la columna J).
 *   Solo se toca el estado con fijos del mes en curso.
 *
 * Sentido inverso (action "pull"): Platita pide los importes y vencimientos de Pagos mensuales
 *   y los ingresos de la pestaña "Ingresos" que Claude anotó desde el mail, y se los muestra a Diego
 *   como "cargado por Claude" para confirmar o descartar. Con action "ack" Platita anota en la
 *   planilla lo que se confirmó o descartó (columna J en Pagos; Estado e ID Platita en Ingresos).
 *
 * Solo acepta pedidos con una sesión válida de Platita de ese mail.
 * Cada fila lleva el id de Platita en la columna G, así un gasto nunca queda dos veces.
 */

const HOJA = 'Gastos';
const COL_ID = 7; // G
const ENCABEZADO_ID = 'ID Platita';

const CATEGORIAS = {
  'Salud': ['Obra Social / Prepaga', 'Farmacia', 'Médico / Clínica', 'Dentista', 'Oftalmólogo', 'Psicólogo',
    'Nutricionista', 'Kinesiología', 'Análisis Clínicos', 'Óptica', 'Suplementos'],
  'Auto': ['Combustible', 'Peaje', 'Estacionamiento', 'Seguro Vehículo', 'Patente', 'Mantenimiento Vehículo', 'Lavado de Auto'],
  'Salidas': ['Café y Bebidas', 'Comida Rápida', 'Restaurante', 'Delivery', 'Heladería', 'Cine', 'Teatro',
    'Salidas / Bares', 'Viajes y Turismo', 'Música / Conciertos'],
  'Tecnología': ['Celular', 'Computadora / Tablet', 'Accesorios Tech', 'Software', 'Suscripciones Online', 'Reparación Tech'],
  'Trámites': ['AFIP / Impuestos', 'Monotributo', 'ABL / Inmobiliario', 'Ingresos Brutos', 'Tasas Municipales'],
  'Regalos': ['Regalos', 'Cumpleaños y Eventos', 'Donaciones'],
  'Hogar y reparaciones': ['Supermercado', 'Almacén', 'Carnicería', 'Verdulería', 'Panadería', 'Fiambrería', 'Pescadería',
    'Dietética', 'Reparaciones', 'Muebles', 'Electrodomésticos', 'Limpieza del Hogar', 'Decoración', 'Jardinería',
    'Materiales de Construcción', 'Mano de Obra', 'Plomería', 'Electricidad del Hogar']
};

function doGet() {
  return json_({ ok: true, mensaje: 'Conexión Platita activa' });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const props = PropertiesService.getScriptProperties();
    verificarUsuario_(body.idToken, props.getProperty('PLATITA_API_KEY'), props.getProperty('EMAIL_PERMITIDO'));
    if (body.action === 'pull') return json_(leer_(props.getProperty('PAGOS_ID')));
    if (body.action === 'ack') {
      const lockAck = LockService.getScriptLock();
      lockAck.waitLock(20000);
      try { return json_(confirmar_(body.ack || {}, props.getProperty('PAGOS_ID'))); }
      finally { lockAck.releaseLock(); }
    }
    const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const hoja = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(HOJA);
      if (!hoja) throw new Error('No encuentro la pestaña ' + HOJA);
      if (hoja.getRange(1, COL_ID).getValue() !== ENCABEZADO_ID) hoja.getRange(1, COL_ID).setValue(ENCABEZADO_ID);
      const fijos = items.filter(function (it) { return it && it.type === 'recurring'; });
      const extras = items.filter(function (it) { return it && it.type !== 'recurring'; });
      const res = body.action === 'delete' ? borrar_(hoja, extras) : guardar_(hoja, extras);
      if (body.action !== 'delete' && fijos.length) {
        const f = guardarFijos_(fijos, props.getProperty('PAGOS_ID'));
        res.fijos = f.hechos;
        res.sinEmparejar = f.sinEmparejar;
      }
      res.ok = true;
      return json_(res);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function verificarUsuario_(idToken, apiKey, emailPermitido) {
  if (!apiKey || !emailPermitido) throw new Error('Faltan las propiedades del script');
  if (!idToken) throw new Error('Falta la sesión de Platita');
  const r = UrlFetchApp.fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(apiKey),
    { method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true }
  );
  if (r.getResponseCode() !== 200) throw new Error('Sesión de Platita vencida o inválida');
  const u = (JSON.parse(r.getContentText()).users || [])[0];
  if (!u || !u.emailVerified || String(u.email).toLowerCase() !== String(emailPermitido).trim().toLowerCase()) {
    throw new Error('Usuario no autorizado');
  }
}

function idsActuales_(hoja) {
  const ultima = hoja.getLastRow();
  if (ultima < 2) return [];
  return hoja.getRange(2, COL_ID, ultima - 1, 1).getValues().map(function (r) { return String(r[0]); });
}

function guardar_(hoja, items) {
  const ids = idsActuales_(hoja);
  let nuevos = 0, actualizados = 0;
  items.forEach(function (it) {
    if (!it || !it.id) return;
    const i = ids.indexOf(String(it.id));
    let fila;
    if (i >= 0) {
      fila = i + 2;
      actualizados++;
    } else {
      fila = hoja.getLastRow() + 1;
      ids.push(String(it.id));
      nuevos++;
    }
    escribir_(hoja, fila, filaDe_(it));
  });
  return { nuevos: nuevos, actualizados: actualizados };
}

function borrar_(hoja, items) {
  const ids = idsActuales_(hoja);
  const filas = [];
  items.forEach(function (it) {
    const i = ids.indexOf(String(it && it.id));
    if (i >= 0) filas.push(i + 2);
  });
  filas.sort(function (a, b) { return b - a; }).forEach(function (f) { hoja.deleteRow(f); });
  return { borrados: filas.length };
}

function escribir_(hoja, fila, valores) {
  hoja.getRange(fila, 1, 1, valores.length).setValues([valores]);
  // Mismo formato de fecha y monto que la fila 2
  if (fila > 2) {
    hoja.getRange(fila, 1).setNumberFormat(hoja.getRange(2, 1).getNumberFormat());
    hoja.getRange(fila, 3).setNumberFormat(hoja.getRange(2, 3).getNumberFormat());
  }
}

function filaDe_(it) {
  const p = String(it.date || '').split('-');
  const fecha = p.length === 3 ? new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])) : new Date();
  const medio = it.paymentMethod === 'credit' ? (it.card || 'Tarjeta de crédito') : 'Débito / efectivo';
  const notas = ['Platita',
    it.category ? 'categoría ' + it.category : '',
    Number(it.cuotas) > 1 ? 'total en ' + it.cuotas + ' cuotas' : '',
    it.note || ''
  ].filter(String).join('. ');
  return [fecha, String(it.name || ''), Number(it.amount) || 0, categoria_(it.category), medio, notas, String(it.id)];
}

function categoria_(cat) {
  if (CATEGORIAS[cat]) return cat; // ya es una de las de la planilla
  for (const grupo in CATEGORIAS) {
    if (CATEGORIAS[grupo].indexOf(cat) >= 0) return grupo;
  }
  return 'Otros';
}

// ---------- Gastos fijos -> Pagos mensuales ----------
const HOJA_PAGOS = 'Pagos';
const P_ITEM = 1, P_EMPRESA = 2, P_IMPORTE = 3, P_VTO = 4, P_FRECUENCIA = 5, P_COMO = 6, P_FUENTE = 7, P_ESTADO = 8, P_CLAVE = 10;
const ENCABEZADO_CLAVE = 'Nombre en Platita';
const PALABRAS_VACIAS = ['de', 'del', 'la', 'el', 'los', 'las', 'y', 'en', 'tarjeta', 'cuota', 'pago', 'mensual'];

function normalizar_(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function palabras_(t) {
  return normalizar_(t).split(' ').filter(function (w) { return w.length >= 3 && PALABRAS_VACIAS.indexOf(w) < 0; });
}

function guardarFijos_(fijos, pagosId) {
  if (!pagosId) throw new Error('Falta la propiedad PAGOS_ID');
  const hoja = SpreadsheetApp.openById(pagosId).getSheetByName(HOJA_PAGOS);
  if (!hoja) throw new Error('No encuentro la pestaña ' + HOJA_PAGOS);
  if (hoja.getRange(1, P_CLAVE).getValue() !== ENCABEZADO_CLAVE) hoja.getRange(1, P_CLAVE).setValue(ENCABEZADO_CLAVE);

  const tz = Session.getScriptTimeZone();
  const mesActual = Utilities.formatDate(new Date(), tz, 'yyyy-MM');
  const hoy = Utilities.formatDate(new Date(), tz, 'dd/MM');
  let hechos = 0;
  const sinEmparejar = [];

  fijos.forEach(function (it) {
    if (!it.name || String(it.date || '').slice(0, 7) !== mesActual) return; // solo el mes en curso
    const clave = normalizar_(it.name);
    const ultima = hoja.getLastRow();
    const datos = ultima > 1 ? hoja.getRange(2, 1, ultima - 1, P_CLAVE).getValues() : [];
    let fila = -1;

    // 1) ya emparejada antes
    for (let i = 0; i < datos.length; i++) if (normalizar_(datos[i][P_CLAVE - 1]) === clave) { fila = i + 2; break; }
    // 2) por nombre: todas las palabras del fijo están en Ítem + Empresa, y una sola fila coincide
    if (fila < 0) {
      const buscadas = palabras_(it.name);
      const candidatas = [];
      if (buscadas.length) datos.forEach(function (r, i) {
        if (r[P_CLAVE - 1]) return;
        const deLaFila = palabras_(r[P_ITEM - 1] + ' ' + r[P_EMPRESA - 1]);
        if (buscadas.every(function (w) { return deLaFila.indexOf(w) >= 0; })) candidatas.push(i + 2);
      });
      if (candidatas.length === 1) fila = candidatas[0];
      if (candidatas.length > 1) { sinEmparejar.push(it.name); return; }
    }

    const importe = Number(it.amount) || 0;
    let estado = 'Pendiente';
    if (it.paid && it.paymentType === 'partial') estado = 'Pago parcial $' + (Number(it.paidAmount) || 0).toLocaleString('es-AR') + ' ' + hoy;
    else if (it.paid) estado = 'Pagado ' + hoy;

    if (fila < 0) {
      fila = hoja.getLastRow() + 1;
      const como = it.isAutoDebit ? 'Débito automático en tarjeta' + (it.card ? ' ' + it.card : '')
        : it.isCardPayment ? 'Pago de tarjeta' : '';
      // El vencimiento es un día del mes (por ejemplo 10): se guarda como texto
      // para que la columna, con formato de fecha, no lo muestre como 10/01/1900.
      hoja.getRange(fila, 4).setNumberFormat('@');
      hoja.getRange(fila, 1, 1, P_CLAVE).setValues([[it.name, '', importe, it.dueDay ? String(it.dueDay) : '', 'Mensual', como, 'Platita', estado, '', it.name]]);
    } else {
      // No pisar con "Pendiente" un pago de este mes ya anotado (por ejemplo, a mano):
      // "Pagado 15/12" o "Pagado 12/2026" cuentan como pagado en diciembre de 2026.
      const estadoActual = String(hoja.getRange(fila, P_ESTADO).getDisplayValue()).trim();
      const mm = mesActual.slice(5), aaaa = mesActual.slice(0, 4);
      const pagadoEsteMes = /^Pagado/i.test(estadoActual) &&
        (new RegExp('\\d{1,2}/' + mm + '$').test(estadoActual) || estadoActual.indexOf(mm + '/' + aaaa) >= 0);
      if (!(estado === 'Pendiente' && pagadoEsteMes)) hoja.getRange(fila, P_ESTADO).setValue(estado);
      if (importe > 0) hoja.getRange(fila, P_IMPORTE).setValue(importe);
      if (!hoja.getRange(fila, P_CLAVE).getValue()) hoja.getRange(fila, P_CLAVE).setValue(it.name);
    }
    hechos++;
  });
  return { hechos: hechos, sinEmparejar: sinEmparejar };
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- Planillas -> Platita (lo que Claude anotó desde el mail) ----------
const HOJA_INGRESOS = 'Ingresos';
// Fecha | Concepto | Monto | De dónde salió | Cobrado | Estado | ID Platita
const I_FECHA = 1, I_CONCEPTO = 2, I_MONTO = 3, I_FUENTE = 4, I_COBRADO = 5, I_ESTADO = 6, I_ID = 7;

function numero_(v) {
  if (typeof v === 'number') return v;
  const t = String(v || '').replace(/[^0-9,.-]/g, '');
  if (!t) return 0;
  // "$ 1.234,56" -> 1234.56
  return Number(t.replace(/\./g, '').replace(',', '.')) || 0;
}
function fechaIso_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  const m = String(v || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2) : '';
}
function diaDelMes_(v) {
  if (v instanceof Date) return v.getDate();
  if (typeof v === 'number') return v >= 1 && v <= 31 ? v : null;
  const t = String(v || '').trim();
  let m = t.match(/^(\d{1,2})\/\d{1,2}\/\d{4}$/);
  if (m) return Number(m[1]);
  m = t.match(/^(\d{1,2})$/);
  return m && Number(m[1]) >= 1 && Number(m[1]) <= 31 ? Number(m[1]) : null;
}

function leer_(pagosId) {
  if (!pagosId) throw new Error('Falta la propiedad PAGOS_ID');
  const libro = SpreadsheetApp.openById(pagosId);
  const tz = Session.getScriptTimeZone();
  const res = { ok: true, mes: Utilities.formatDate(new Date(), tz, 'yyyy-MM'), fijos: [], ingresos: [] };

  const pagos = libro.getSheetByName(HOJA_PAGOS);
  if (pagos && pagos.getLastRow() > 1) {
    const n = pagos.getLastRow() - 1;
    const valores = pagos.getRange(2, 1, n, P_CLAVE).getValues();
    const textos = pagos.getRange(2, 1, n, P_CLAVE).getDisplayValues();
    valores.forEach(function (r, i) {
      const importe = numero_(r[P_IMPORTE - 1]);
      if (!r[P_ITEM - 1] || importe <= 0) return;
      res.fijos.push({
        fila: i + 2,
        item: String(r[P_ITEM - 1]).trim(),
        empresa: String(r[P_EMPRESA - 1] || '').trim(),
        importe: importe,
        dia: diaDelMes_(r[P_VTO - 1]),
        vencimiento: textos[i][P_VTO - 1],
        estado: textos[i][P_ESTADO - 1],
        fuente: textos[i][P_FUENTE - 1],
        como: textos[i][P_COMO - 1],
        clave: String(r[P_CLAVE - 1] || '').trim()
      });
    });
  }

  const ing = libro.getSheetByName(HOJA_INGRESOS);
  if (ing && ing.getLastRow() > 1) {
    const n = ing.getLastRow() - 1;
    ing.getRange(2, 1, n, I_ID).getValues().forEach(function (r, i) {
      const estado = normalizar_(r[I_ESTADO - 1]);
      if (estado && estado !== 'para confirmar') return;
      const monto = numero_(r[I_MONTO - 1]);
      if (!r[I_CONCEPTO - 1] || monto <= 0) return;
      res.ingresos.push({
        fila: i + 2,
        fecha: fechaIso_(r[I_FECHA - 1], tz),
        concepto: String(r[I_CONCEPTO - 1]).trim(),
        monto: monto,
        fuente: String(r[I_FUENTE - 1] || '').trim(),
        cobrado: /^s[ií]/i.test(String(r[I_COBRADO - 1] || '').trim())
      });
    });
  }
  return res;
}

// Anota en la planilla lo que Diego confirmó o descartó en Platita.
// Antes de escribir revisa que la fila siga siendo la misma (por si alguien movió filas).
function confirmar_(ack, pagosId) {
  const libro = SpreadsheetApp.openById(pagosId);
  const fila = Number(ack.fila);
  if (!(fila >= 2)) throw new Error('Fila inválida');
  if (ack.tipo === 'fijo') {
    const hoja = libro.getSheetByName(HOJA_PAGOS);
    if (normalizar_(hoja.getRange(fila, P_ITEM).getValue()) !== normalizar_(ack.item)) throw new Error('La fila de Pagos mensuales cambió; volvé a revisar');
    if (!hoja.getRange(fila, P_CLAVE).getValue() && ack.nombre) hoja.getRange(fila, P_CLAVE).setValue(String(ack.nombre));
    return { ok: true };
  }
  if (ack.tipo === 'ingreso') {
    const hoja = libro.getSheetByName(HOJA_INGRESOS);
    if (!hoja) throw new Error('No encuentro la pestaña ' + HOJA_INGRESOS);
    const r = hoja.getRange(fila, 1, 1, I_ID).getValues()[0];
    if (normalizar_(r[I_CONCEPTO - 1]) !== normalizar_(ack.concepto) || Math.abs(numero_(r[I_MONTO - 1]) - Number(ack.monto)) > 0.5) {
      throw new Error('La fila de Ingresos cambió; volvé a revisar');
    }
    hoja.getRange(fila, I_ESTADO).setValue(ack.estado === 'Descartado' ? 'Descartado' : 'En Platita');
    if (ack.platitaId) hoja.getRange(fila, I_ID).setValue(String(ack.platitaId));
    return { ok: true };
  }
  throw new Error('Tipo desconocido');
}
