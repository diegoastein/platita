/**
 * Platita -> planilla "Gastos extras"
 *
 * Va en la planilla: Extensiones > Apps Script. Se publica como aplicación web.
 * Propiedades del script (Configuración del proyecto > Propiedades del script):
 *   PLATITA_API_KEY  apiKey del proyecto Firebase de Platita (la de index.html)
 *   EMAIL_PERMITIDO  el mail de Google con el que entrás a Platita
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
    const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const hoja = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(HOJA);
      if (!hoja) throw new Error('No encuentro la pestaña ' + HOJA);
      if (hoja.getRange(1, COL_ID).getValue() !== ENCABEZADO_ID) hoja.getRange(1, COL_ID).setValue(ENCABEZADO_ID);
      const res = body.action === 'delete' ? borrar_(hoja, items) : guardar_(hoja, items);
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

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
