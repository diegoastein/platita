/**
 * Platita <-> planillas "Gastos extras" y "Pagos mensuales" (versión 2: puente fijo)
 *
 * Va en la planilla "Gastos extras": Extensiones > Apps Script. Se publica como aplicación web.
 * Propiedades del script (Configuración del proyecto > Propiedades del script):
 *   PLATITA_API_KEY  apiKey del proyecto Firebase de Platita (la de index.html)
 *   EMAIL_PERMITIDO  el mail de Google con el que entrás a Platita
 *   PAGOS_ID         el id de la planilla "Pagos mensuales" (lo que va entre /d/ y /edit en su URL)
 *
 * Este script no decide nada: solo lee y escribe filas de estas dos planillas, y de ninguna otra.
 * Qué fila corresponde a cada gasto, las categorías, el débito automático, lo que Claude anotó
 * para confirmar, etc., lo resuelve Platita. Así los cambios se publican en Platita y este
 * script no hace falta volver a pegarlo.
 *
 * Solo acepta pedidos con una sesión válida de Platita del mail permitido.
 *
 * Acciones (POST con { idToken, action, ... }):
 *   version   -> { version, hoy }
 *   leer      { lecturas: [{ libro, hoja }] } -> { hojas: [{ existe, valores, textos }] }
 *   escribir  { tandas: [{ libro, hoja, ops: [...] }] } -> { tandas: [[resultado por op]] }
 * libro: 'extras' (esta planilla) o 'pagos' (PAGOS_ID).
 * ops:
 *   { tipo: 'celdas', fila, col, valores: [[...]], texto, si }   escribe un bloque
 *   { tipo: 'agregar', valores: [...], texto: [cols], unico: { col, valor }, siExiste: 'actualizar', formatoDe }
 *       agrega una fila al final; con "unico" no la duplica (si ya hay una con ese valor, la actualiza o la deja)
 *   { tipo: 'borrar', fila, si }                                  borra la fila
 *   si: [{ col, valor, monto }]  la op solo se hace si la fila todavía tiene esos valores
 *   formatoDe: { fila, cols }     copia el formato de número de esa fila en esas columnas
 * Fechas: al leer, una celda con fecha vuelve como "yyyy-MM-dd". Al escribir, { fecha: 'yyyy-MM-dd' } se guarda como fecha.
 */

const VERSION = 2;
const MAX_OPS = 800;
const MAX_COLS = 30;

function doGet() {
  return json_({ ok: true, mensaje: 'Conexión Platita activa', version: VERSION });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const props = PropertiesService.getScriptProperties();
    verificarUsuario_(body.idToken, props.getProperty('PLATITA_API_KEY'), props.getProperty('EMAIL_PERMITIDO'));
    const tz = Session.getScriptTimeZone();
    const base = { ok: true, version: VERSION, hoy: Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd') };

    if (body.action === 'version') return json_(base);

    if (body.action === 'leer') {
      const lecturas = Array.isArray(body.lecturas) ? body.lecturas.slice(0, 10) : [];
      base.hojas = lecturas.map(function (l) { return leerHoja_(libro_(l.libro, props), l.hoja, tz); });
      return json_(base);
    }

    if (body.action === 'escribir') {
      const tandas = Array.isArray(body.tandas) ? body.tandas.slice(0, 10) : [];
      let total = 0;
      tandas.forEach(function (t) { total += Array.isArray(t.ops) ? t.ops.length : 0; });
      if (total > MAX_OPS) throw new Error('Demasiados cambios juntos (' + total + ')');
      const lock = LockService.getScriptLock();
      lock.waitLock(20000);
      try {
        base.tandas = tandas.map(function (t) {
          const hoja = libro_(t.libro, props).getSheetByName(String(t.hoja || ''));
          if (!hoja) throw new Error('No encuentro la pestaña ' + t.hoja);
          return (t.ops || []).map(function (op) { return aplicar_(hoja, op, tz); });
        });
      } finally {
        lock.releaseLock();
      }
      return json_(base);
    }

    throw new Error('Acción desconocida (' + body.action + '). Volvé a cargar Platita.');
  } catch (err) {
    return json_({ ok: false, version: VERSION, error: String(err && err.message || err) });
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

// Solo estas dos planillas
function libro_(nombre, props) {
  if (nombre === 'extras') return SpreadsheetApp.getActiveSpreadsheet();
  if (nombre === 'pagos') {
    const id = props.getProperty('PAGOS_ID');
    if (!id) throw new Error('Falta la propiedad PAGOS_ID');
    return SpreadsheetApp.openById(id);
  }
  throw new Error('Planilla desconocida');
}

function leerHoja_(libro, nombre, tz) {
  const hoja = libro.getSheetByName(String(nombre || ''));
  if (!hoja) return { existe: false, valores: [], textos: [] };
  const rango = hoja.getDataRange();
  const valores = rango.getValues().map(function (r) {
    return r.map(function (v) { return v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : v; });
  });
  return { existe: true, valores: valores, textos: rango.getDisplayValues() };
}

function aplicar_(hoja, op, tz) {
  op = op || {};
  if (op.tipo === 'celdas') {
    const fila = entero_(op.fila, 1), col = entero_(op.col, 1);
    const valores = matriz_(op.valores, tz);
    const fallo = fallo_(hoja, fila, op.si, tz);
    if (fallo !== null) return { hecho: false, fila: fila, motivo: 'cambio', col: fallo };
    const rango = hoja.getRange(fila, col, valores.length, valores[0].length);
    if (op.texto) rango.setNumberFormat('@');
    rango.setValues(valores);
    return { hecho: true, fila: fila };
  }
  if (op.tipo === 'agregar') {
    const valores = matriz_([op.valores], tz);
    let fila = -1, existia = false;
    if (op.unico) {
      const col = entero_(op.unico.col, 1), buscado = normalizar_(op.unico.valor);
      const ultima = hoja.getLastRow();
      if (buscado && ultima >= 2) {
        const vals = hoja.getRange(2, col, ultima - 1, 1).getValues();
        for (let i = 0; i < vals.length; i++) if (normalizar_(texto_(vals[i][0], tz)) === buscado) { fila = i + 2; existia = true; break; }
      }
      if (existia && op.siExiste !== 'actualizar') return { hecho: false, fila: fila, existia: true };
    }
    if (fila < 0) fila = hoja.getLastRow() + 1;
    const rango = hoja.getRange(fila, 1, 1, valores[0].length);
    (Array.isArray(op.texto) ? op.texto : []).forEach(function (c) { hoja.getRange(fila, entero_(c, 1)).setNumberFormat('@'); });
    rango.setValues(valores);
    if (op.formatoDe && fila > entero_(op.formatoDe.fila, 1)) {
      (op.formatoDe.cols || []).forEach(function (c) {
        hoja.getRange(fila, entero_(c, 1)).setNumberFormat(hoja.getRange(entero_(op.formatoDe.fila, 1), entero_(c, 1)).getNumberFormat());
      });
    }
    return { hecho: true, fila: fila, existia: existia };
  }
  if (op.tipo === 'borrar') {
    const fila = entero_(op.fila, 2);
    if (fila > hoja.getLastRow() || !cumple_(hoja, fila, op.si, tz)) return { hecho: false, fila: fila, motivo: 'cambio' };
    hoja.deleteRow(fila);
    return { hecho: true, fila: fila };
  }
  throw new Error('Operación desconocida');
}

// ¿La fila sigue teniendo lo que Platita leyó? (por si alguien movió o cambió filas en el medio)
function cumple_(hoja, fila, si, tz) {
  return fallo_(hoja, fila, si, tz) === null;
}
function fallo_(hoja, fila, si, tz) {
  const conds = Array.isArray(si) ? si : (si ? [si] : []);
  for (let i = 0; i < conds.length; i++) {
    const c = conds[i];
    const v = hoja.getRange(fila, entero_(c.col, 1)).getValue();
    const ok = c.monto ? Math.abs(numero_(v) - Number(c.valor)) <= 0.5 : normalizar_(texto_(v, tz)) === normalizar_(c.valor);
    if (!ok) return entero_(c.col, 1);
  }
  return null;
}

function matriz_(valores, tz) {
  if (!Array.isArray(valores) || !valores.length || !Array.isArray(valores[0]) || !valores[0].length) throw new Error('Faltan valores');
  const ancho = valores[0].length;
  if (ancho > MAX_COLS || valores.length > 500) throw new Error('Bloque demasiado grande');
  return valores.map(function (r) {
    if (!Array.isArray(r) || r.length !== ancho) throw new Error('Filas de distinto ancho');
    return r.map(function (v) {
      if (v === null || v === undefined) return '';
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
      if (typeof v === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(v.fecha))) {
        const p = v.fecha.split('-');
        return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
      }
      throw new Error('Valor no permitido');
    });
  });
}

function entero_(v, min) {
  const n = Math.floor(Number(v));
  if (!(n >= min)) throw new Error('Fila o columna inválida');
  return n;
}
function texto_(v, tz) {
  return v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : String(v === null || v === undefined ? '' : v);
}
function normalizar_(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function numero_(v) {
  if (typeof v === 'number') return v;
  const t = String(v || '').replace(/[^0-9,.-]/g, '');
  if (!t) return 0;
  return Number(t.replace(/\./g, '').replace(',', '.')) || 0;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
