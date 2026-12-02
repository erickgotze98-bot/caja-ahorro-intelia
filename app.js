import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://gxqcybqrxvpqwrfsswae.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_xxiM51iKXpbYCdxOe_vj-g_C6Mr4CyS";
const PASSWORD_RECOVERY_KEY = "mi-caja-password-recovery";
const MAX_DB_AMOUNT = 9999999999.99;
const LARGE_AMOUNT_CONFIRMATION = 100000;
function storedPasswordRecovery() {
  try { return sessionStorage.getItem(PASSWORD_RECOVERY_KEY) === "true"; }
  catch { return false; }
}
function hasPasswordRecoveryMarker() {
  const query = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  return [query, hash].some((params) => String(params.get("type") || "").toLowerCase() === "recovery");
}
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});

const authScreen = document.querySelector("#auth-screen");
const appScreen = document.querySelector("#app-screen");
const toastRegion = document.querySelector("#toast-region");
const viewNames = {
  inicio: "Resumen", prestamos: "Préstamos",
  personas: "Contactos", alertas: "Pendientes", movimientos: "Movimientos",
  cobrar: "Registrar pago", temporadas: "Historial de cajas", calendario: "Calendario",
  "calendario-contacto": "Calendario del contacto"
};
const movementLabels = {
  ahorro_semanal: "Ahorro semanal", abono_prestamo: "Abono a préstamo",
  pago_multa: "Pago de multa", retiro_caja: "Retiro de caja", gasto: "Gasto",
  ajuste_ingreso: "Entrada de dinero", ajuste_egreso: "Salida de dinero",
  desembolso_prestamo: "Préstamo entregado"
};
const paymentLabels = { efectivo: "Efectivo", transferencia: "Transferencia" };
const state = {
  session: null, user: null, view: "inicio", cycles: [], people: [], loans: [],
  transactions: [], arqueos: [], gains: [], closures: [], shares: [], liquidity: null,
  expectedBalances: null, flow: [], pending: [], selectedCycleId: null, loading: false,
  syncing: false, actionBusy: false, refreshAt: null, menuOpen: false,
  selectedPersonId: null, personSearch: "", selectedStatementMonth: "", statementPersonId: null, selectedLoanForPayment: null,
  showMovementForm: false, showPersonForm: false, showLoanForm: false, loanPersonChoice: "", contactPhones: {},
  collectionPersonId: null, collectionReturnView: "alertas",
  whatsappPersonId: null, frequencyEditorPersonId: null, frequencySavingId: null,
  calendarPersonId: null, calendarCycleId: null, calendarMonth: "", calendarWeek: "", collectionDate: null,
  personFilter: "all", missedWeeks: {}, isDemo: false, accessConfirmed: false, mustChangePassword: false,
  passwordRecovery: storedPasswordRecovery() || hasPasswordRecoveryMarker()
};

function setPasswordRecovery(active) {
  state.passwordRecovery = active;
  try {
    if (active) sessionStorage.setItem(PASSWORD_RECOVERY_KEY, "true");
    else sessionStorage.removeItem(PASSWORD_RECOVERY_KEY);
  } catch {}
}

const DB_NAME = "mi-caja-offline-v1";
const DB_VERSION = 4;
let dbPromise;
let refreshPromise;
let refreshPromiseOwner = null;
let sessionTransition = 0;
let cancellingTransaction = false;
let verifyingAccess = false;
let enteringDemo = false;
let authBootstrap = true;
const contactCreatePromises = new Map();
const queueChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("mi-caja-queue") : null;

function announceQueueChange(ownerId) {
  if (!ownerId) return;
  if (queueChannel) queueChannel.postMessage({ owner_id: ownerId });
  else {
    try { localStorage.setItem("mi-caja-queue-change", `${ownerId}:${Date.now()}:${crypto.randomUUID()}`); } catch {}
  }
}

if (queueChannel) {
  queueChannel.addEventListener("message", (event) => {
    if (event.data?.owner_id === state.user?.id) refreshPending();
  });
}

function h(value = "") {
  return String(value ?? "").replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
}

function normalizedPersonName(value) {
  return String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("es-MX").normalize("NFD").replace(/\p{M}/gu, "");
}

function money(value = 0) {
  return new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN", maximumFractionDigits: 2 }).format(Number(value) || 0);
}

function moneyInputValue(value) {
  const raw = String(value ?? "").trim().replace(/\s/g, "").replace(/\$/g, "").replace(/,/g, "");
  if (!raw) return 0;
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) return Number.NaN;
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] || "").padEnd(2, "0") || "0");
  const signed = match[1] ? -cents : cents;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) return Number.NaN;
  return Number(signed) / 100;
}

function centsFromAmount(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return 0;
    return Math.round(value * 100);
  }
  const parsed = moneyInputValue(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
}

function sumMoney(rows, selectAmount) {
  const cents = rows.reduce((total, row) => total + BigInt(centsFromAmount(selectAmount(row))), 0n);
  return Number(cents) / 100;
}

function addMoney(left, right) {
  return Number(BigInt(centsFromAmount(left)) + BigInt(centsFromAmount(right))) / 100;
}

function dayDifference(later, earlier) {
  return Math.floor((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86400000);
}

function monthLastDay(value) {
  const [year, month] = value.slice(0, 7).split("-").map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function accruedInterest(capital, rate, periods) {
  if (!periods) return 0;
  const capitalCents = BigInt(centsFromAmount(capital));
  const basisPoints = BigInt(Math.max(0, Math.round(Number(rate) * 10000)));
  const onePeriodCents = (capitalCents * basisPoints + 5000n) / 10000n;
  return Number(onePeriodCents * BigInt(periods)) / 100;
}

function moneyField(name, id, { value = "", required = false, placeholder = "0.00", extra = "" } = {}) {
  return `<span class="money-input"><span aria-hidden="true">$</span><input class="field money-input-control" name="${h(name)}" ${id ? `id="${h(id)}"` : ""} type="text" inputmode="decimal" autocomplete="off" data-money-input ${required ? "required" : ""} value="${h(value)}" placeholder="${h(placeholder)}" ${extra} /></span>`;
}

function dateText(value) {
  if (!value) return "—";
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("es-MX", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}

function todayMx() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function lastSaturdayOnOrBefore(value = todayMx()) {
  const weekday = new Date(`${value}T00:00:00Z`).getUTCDay();
  return addDays(value, -((weekday + 1) % 7));
}

function isSaturday(value) {
  if (!value) return false;
  return new Date(`${value}T00:00:00Z`).getUTCDay() === 6;
}

function addDays(value, days) {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isOnline() { return navigator.onLine; }

function toast(message, type = "info") {
  const color = type === "error" ? "border-rose-200 bg-rose-50 text-rose-800" : type === "success" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-teal-100 bg-white text-ink";
  const node = document.createElement("div");
  node.className = `pointer-events-auto rounded-xl border px-4 py-3 text-sm font-semibold shadow-soft ${color}`;
  node.textContent = message;
  toastRegion.append(node);
  window.setTimeout(() => node.remove(), 5000);
}

function isNetworkError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return !isOnline() || message.includes("fetch") || message.includes("network") || message.includes("failed to send") || message.includes("load failed") || message.includes("err_internet_disconnected");
}

function isDefinitiveServerRejection(error) {
  const code = String(error?.code || "");
  const status = Number(error?.status || error?.statusCode || 0);
  // Only data/permission/schema errors are permanent. Availability errors,
  // transaction conflicts and unknown SQLSTATEs stay retryable.
  if (/^(08|40|53|54|55|57|58)/.test(code)) return false;
  if (/^(22|23|28|42)/.test(code) || code === "42501" || code === "P0001") return true;
  return [400, 404, 409, 410, 422].includes(status);
}

function friendlyError(error) {
  const message = String(error?.message || error || "");
  const lower = message.toLowerCase();
  if (lower.includes("crear_socio_cliente") || lower.includes("crear_prestamo_con_contacto") || lower.includes("mi_caja_requiere_cambio_contrasena") || lower.includes("alta de contactos por rpc")) return "Falta aplicar en Supabase una migración de seguridad de Mi Caja. Revisa las migraciones y vuelve a intentarlo.";
  if (lower.includes("debes cambiar tu contraseña")) return "Antes de entrar, cambia tu contraseña nueva desde el formulario que aparece.";
  if (lower.includes("folio de alta ya se usó")) return "Este intento ya se guardó con otros datos. Revisa Contactos y empieza un alta nueva con la información correcta.";
  if (lower.includes("la solicitud de alta necesita un folio")) return "No pudimos conservar el folio de este alta. Actualiza la página y vuelve a intentar.";
  if (lower.includes("nombre de hasta 200 caracteres")) return "Escribe un nombre de hasta 200 caracteres.";
  if (lower.includes("límite de crédito debe ser cero o mayor")) return "El límite de crédito debe ser cero o mayor y tener máximo dos decimales.";
  if (lower.includes("email rate limit") || lower.includes("over_email_send_rate_limit") || lower.includes("too many requests")) return "Se alcanzó el límite temporal de correos. Espera un poco y vuelve a solicitar un solo enlace.";
  if (lower.includes("otp_expired") || lower.includes("token has expired") || lower.includes("expired token")) return "El enlace venció o ya se usó. Solicita uno nuevo desde esta pantalla.";
  if (lower.includes("p_id ya fue usado")) return "Este folio ya se usó con otros datos. El movimiento original se conserva para evitar duplicarlo.";
  if (lower.includes("no autenticado") || lower.includes("jwt expired")) return "Tu sesión terminó. Vuelve a entrar para continuar.";
  if (lower.includes("debe ser sabado") || lower.includes("debe ser sábado")) return "Elige un sábado para la fecha del movimiento.";
  if (lower.includes("no se permiten operaciones futuras") || lower.includes("sabado futuro") || lower.includes("sábado futuro")) return "No puedes registrar una fecha futura.";
  if (lower.includes("fecha queda fuera del ciclo") || lower.includes("fuera del ciclo")) return "La fecha debe quedar dentro de la caja abierta.";
  if (lower.includes("periodo ya fue cerrado") || lower.includes("período ya fue cerrado")) return "Ese sábado ya se cerró. Elige una fecha que siga abierta.";
  if (lower.includes("arqueo debe ser secuencial")) return "Debes cerrar los sábados en orden. Revisa cuál fecha sigue.";
  if (lower.includes("requiere nota de ajuste")) return "La diferencia supera $10. Escribe una explicación de al menos cinco caracteres.";
  if (lower.includes("excede el saldo pendiente")) return "El abono es mayor que lo que falta por pagar.";
  if (lower.includes("no se puede anular este abono porque hay pagos posteriores")) return "No se puede anular este pago porque ya hay abonos posteriores; así protegemos el cálculo de réditos que ya quedó guardado.";
  if (lower.includes("no se permite registrar un abono anterior") || lower.includes("fecha del abono debe ser igual o posterior")) return "Ese préstamo ya tiene un pago más reciente. Elige una fecha igual o posterior para conservar el orden del cálculo.";
  if (lower.includes("calcular réditos en una fecha futura")) return "No puedes calcular réditos en una fecha futura.";
  if (lower.includes("saldo negativo") || lower.includes("saldos no pueden ser negativos")) return "Este movimiento dejaría el dinero disponible por debajo de cero.";
  if (lower.includes("el monto debe ser mayor") || lower.includes("maximo dos decimales") || lower.includes("máximo dos decimales")) return "Revisa que el monto sea mayor que cero y tenga máximo dos decimales.";
  if (lower.includes("asegurar_caja_automatica") || lower.includes("could not find the function") || lower.includes("function public.asegurar")) return "Falta activar la actualización de temporadas automáticas en Supabase. Aplica la migración del proyecto y vuelve a intentarlo.";
  if (lower.includes("ya existe una caja registrada para esta temporada")) return "Ya hay una caja guardada para estas fechas. Revisa el historial o contacta a quien administra la base.";
  if (lower.includes("la siguiente temporada comienza")) return "La temporada nueva todavía no empieza. Vuelve a registrar cuando llegue el primer sábado de diciembre.";
  if (lower.includes("metodo de pago invalido") || lower.includes("método de pago inválido")) return "Elige efectivo o transferencia como forma de pago.";
  if (lower.includes("vencimiento excede") || lower.includes("fecha final del ciclo")) return "El pago de este préstamo quedaría después de la entrega de la caja. Elige otra fecha.";
  if (lower.includes("limite de credito") || lower.includes("límite de crédito")) return "El préstamo supera el límite de crédito de esta persona.";
  if (lower.includes("vulneraria reserva") || lower.includes("vulneraría reserva")) return "El préstamo dejaría menos dinero que la reserva mínima.";
  if (lower.includes("solo participantes activos")) return "Solo las personas activas pueden recibir un préstamo.";
  if (lower.includes("no se cierra el ciclo con prestamos") || lower.includes("préstamos cuyo saldo")) return "Aún quedan préstamos por cobrar. Registra los abonos antes de entregar la caja.";
  if (lower.includes("ultimo sabado del ciclo") || lower.includes("último sábado del ciclo")) return "Primero realiza el conteo final de la temporada.";
  if (lower.includes("diferencia supera $10")) return "La diferencia supera $10. Escribe una explicación de al menos cinco caracteres.";
  if (lower.includes("no hay ahorro positivo")) return "Aún no hay aportaciones para calcular las ganancias de esta temporada.";
  if (lower.includes("duplicate key") || lower.includes("ex_ciclos_sin_traslape")) return "Ese período se cruza con otra caja que ya existe.";
  if (lower.includes("permission denied") || lower.includes("row-level security") || lower.includes("rls")) return "Esta cuenta no tiene permiso para ese cambio. Vuelve a entrar con la cuenta administradora.";
  if (lower.includes("foreign key") || lower.includes("violates check") || lower.includes("not-null") || lower.includes("null value")) return "Algún dato no coincide con las reglas de la caja. Revisa la persona, el préstamo y la fecha.";
  if (isNetworkError(error)) return "No se pudo conectar con Supabase. Revisa tu internet y vuelve a intentar; si estabas guardando un movimiento, confirma primero si quedó registrado antes de repetirlo.";
  return "No se pudo completar la operación. Revisa los datos y los permisos de la cuenta; si continúa, solicita una revisión.";
}

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) { reject(new Error("Este navegador no permite guardar datos sin conexión.")); return; }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains("queue")) {
          const queue = database.createObjectStore("queue", { keyPath: "id" });
          queue.createIndex("owner_id", "owner_id", { unique: false });
        }
        if (!database.objectStoreNames.contains("cache")) database.createObjectStore("cache", { keyPath: "key" });
        if (!database.objectStoreNames.contains("contact_phones")) database.createObjectStore("contact_phones", { keyPath: "key" });
        if (!database.objectStoreNames.contains("contact_attempts")) database.createObjectStore("contact_attempts", { keyPath: "key" });
        if (!database.objectStoreNames.contains("loan_attempts")) database.createObjectStore("loan_attempts", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("No se pudo abrir el almacenamiento local."));
    });
  }
  return dbPromise;
}

async function storeGetAll(storeName) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const request = database.transaction(storeName, "readonly").objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function storeGetOrAdd(storeName, value) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, "readwrite");
    const store = transaction.objectStore(storeName);
    const request = store.get(value.key);
    let result;
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    request.onsuccess = () => {
      if (request.result) { result = request.result; return; }
      const addRequest = store.add(value);
      addRequest.onsuccess = () => { result = value; };
      addRequest.onerror = () => fail(addRequest.error || new Error("No se pudo guardar el folio del alta en este teléfono."));
    };
    request.onerror = () => fail(request.error || new Error("No se pudo revisar el folio guardado en este teléfono."));
    transaction.oncomplete = () => { if (!settled) { settled = true; resolve(result); } };
    transaction.onerror = () => fail(transaction.error || new Error("No se pudo guardar el folio del alta en este teléfono."));
    transaction.onabort = () => fail(transaction.error || new Error("No se pudo completar el guardado del folio en este teléfono."));
  });
}

async function storePut(storeName, value) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, "readwrite");
    const request = transaction.objectStore(storeName).put(value);
    let result;
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => fail(request.error || new Error("No se pudo guardar la información en este teléfono."));
    transaction.oncomplete = () => {
      if (storeName === "queue") announceQueueChange(value.owner_id);
      if (!settled) { settled = true; resolve(result); }
    };
    transaction.onerror = () => fail(transaction.error || new Error("No se pudo guardar la información en este teléfono."));
    transaction.onabort = () => fail(transaction.error || new Error("No se pudo completar el guardado en este teléfono."));
  });
}

async function storeQueueRecords(records) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("queue", "readwrite");
    const store = transaction.objectStore("queue");
    for (const record of records) store.put(record);
    transaction.oncomplete = () => { announceQueueChange(records[0]?.owner_id); resolve(); };
    transaction.onerror = () => reject(transaction.error || new Error("No se pudo guardar el pago en este teléfono."));
    transaction.onabort = () => reject(transaction.error || new Error("No se pudo guardar el pago en este teléfono."));
  });
}

async function storeDelete(storeName, key) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, "readwrite");
    const request = transaction.objectStore(storeName).delete(key);
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    request.onerror = () => fail(request.error || new Error("No se pudo quitar la información de este teléfono."));
    transaction.oncomplete = () => {
      if (storeName === "queue") announceQueueChange(state.user?.id);
      if (!settled) { settled = true; resolve(); }
    };
    transaction.onerror = () => fail(transaction.error || new Error("No se pudo quitar la información de este teléfono."));
    transaction.onabort = () => fail(transaction.error || new Error("No se pudo completar el cambio en este teléfono."));
  });
}

async function contactAttemptKey(userId, name, type, limit, frequency = "semanal") {
  if (!window.crypto?.subtle || typeof TextEncoder === "undefined") throw new Error("Este navegador no permite conservar el folio del alta. Actualiza el navegador e intenta de nuevo.");
  const source = JSON.stringify([userId, type, String(name || "").trim().replace(/\s+/g, " "), Number(limit).toFixed(2), frequency]);
  const digest = new Uint8Array(await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${userId}:${hash}`;
}

async function clearContactAttempt(userId, name, type, limit, frequency = "semanal") {
  try { await storeDelete("contact_attempts", await contactAttemptKey(userId, name, type, limit, frequency)); } catch {}
}

async function createContactViaRpc({ name, type, limit, frequency = "semanal" }) {
  const userId = state.user?.id;
  if (!userId) throw new Error("No autenticado.");
  const cleanName = String(name || "").trim().replace(/\s+/g, " ");
  const cleanLimit = Number(Number(limit).toFixed(2));
  const key = await contactAttemptKey(userId, cleanName, type, cleanLimit, frequency);
  if (contactCreatePromises.has(key)) return contactCreatePromises.get(key);

  const task = (async () => {
    let attempt = await storeGetOrAdd("contact_attempts", {
      key, owner_id: userId, name: cleanName, type, limit: cleanLimit, frequency,
      p_id: window.crypto.randomUUID(), created_at: new Date().toISOString()
    });
    if (attempt && (attempt.owner_id !== userId || attempt.name !== cleanName || attempt.type !== type || attempt.limit !== cleanLimit || attempt.frequency !== frequency)) {
      throw new Error("No se pudo confirmar un alta anterior. Revisa la conexión y vuelve a intentar.");
    }

    const { data: id, error } = await supabase.rpc("crear_socio_cliente", {
      p_nombre: cleanName, p_tipo: type, p_limite_credito: cleanLimit, p_id: attempt.p_id,
      p_frecuencia_aportacion: frequency
    });
    if (error) throw error;
    if (typeof id !== "string" || !id) throw new Error("Supabase no confirmó el alta del contacto. Intenta de nuevo con el mismo folio.");

    const { data: person, error: readError } = await supabase.from("socios_y_clientes")
      .select("id,owner_id,nombre,tipo,estatus,limite_credito,frecuencia_aportacion,frecuencia_efectiva_desde,creado_at")
      .eq("id", id).single();
    if (readError) throw readError;
    if (!person || person.owner_id !== userId) throw new Error("No pudimos confirmar el contacto en tu cuenta. Actualiza la lista antes de repetir el alta.");
    await clearContactAttempt(userId, cleanName, type, cleanLimit);
    return person;
  })();

  contactCreatePromises.set(key, task);
  try { return await task; }
  finally { if (contactCreatePromises.get(key) === task) contactCreatePromises.delete(key); }
}

async function getLoanAttempt(signature) {
  const userId = state.user?.id;
  if (!userId) throw new Error("No autenticado.");
  const key = `new-external-loan:${userId}`;
  const attempt = await storeGetOrAdd("loan_attempts", {
    key, owner_id: userId, signature,
    p_contacto_id: crypto.randomUUID(), p_prestamo_id: crypto.randomUUID(),
    created_at: new Date().toISOString()
  });
  if (attempt.owner_id !== userId || attempt.signature !== signature) {
    throw new Error("Hay un préstamo anterior cuya respuesta no se confirmó. Repite exactamente los mismos datos para verificarlo antes de iniciar otro.");
  }
  return attempt;
}

async function clearLoanAttempt(userId = state.user?.id) {
  if (!userId) return;
  try { await storeDelete("loan_attempts", `new-external-loan:${userId}`); } catch {}
}

function cacheKey(name, userId = state.user?.id) { return `${userId || "signed-out"}:${name}`; }

function phoneKey(personId, userId = state.user?.id) { return `${userId || "signed-out"}:${personId}`; }

async function saveContactPhone(personId, phone, userId = state.user?.id) {
  const clean = String(phone || "").replace(/\D/g, "");
  if (!clean || !userId) return false;
  try {
    await storePut("contact_phones", { key: phoneKey(personId, userId), phone: clean });
    if (state.user?.id === userId) state.contactPhones[personId] = clean;
    return true;
  } catch {
    return false;
  }
}

async function loadContactPhones(userId = state.user?.id) {
  if (!userId) { state.contactPhones = {}; return; }
  try {
    const prefix = `${userId}:`;
    const rows = await storeGetAll("contact_phones");
    if (state.user?.id !== userId) return;
    state.contactPhones = Object.fromEntries(rows
      .filter((row) => row.key.startsWith(prefix)).map((row) => [row.key.slice(prefix.length), row.phone]));
  } catch { state.contactPhones = {}; }
}

async function getContactPhone(personId, userId = state.user?.id) {
  const key = phoneKey(personId, userId);
  try {
    const database = await db();
    return await new Promise((resolve, reject) => {
      const request = database.transaction("contact_phones", "readonly").objectStore("contact_phones").get(key);
      request.onsuccess = () => resolve(request.result?.phone || "");
      request.onerror = () => reject(request.error);
    });
  } catch { return ""; }
}

function firstName(user = state.user) {
  const fromMetadata = String(user?.user_metadata?.full_name || user?.user_metadata?.name || "").trim();
  const fromEmail = String(user?.email?.split("@")[0] || "").replace(/\d.*$/, "");
  const first = (fromMetadata || fromEmail).split(/[\s._-]+/)[0] || "";
  return first ? first[0].toLocaleUpperCase("es") + first.slice(1) : "";
}

function accrueDemoLoanInterest(loan, asOf) {
  const calculatedThrough = loan.fecha_ultimo_calculo_interes || loan.fecha_desembolso;
  const newPeriods = Math.max(0, Math.floor(Math.max(0, dayDifference(asOf, calculatedThrough)) / 15));
  if (!newPeriods) return;
  const amount = accruedInterest(loanCapitalBalance(loan), Number(loan.tasa_interes || 0.05), newPeriods);
  if (amount > 0) loan.interes_total = addMoney(loan.interes_total || 0, amount);
  loan.fecha_ultimo_calculo_interes = addDays(calculatedThrough, newPeriods * 15);
}

function loanInterestBalance(loan, asOf = todayMx()) {
  const paid = sumMoney(state.transactions.filter((tx) => tx.prestamo_id === loan.id && tx.tipo_movimiento === "abono_prestamo" && !tx.anulado), (tx) => tx.interes_aplicado);
  const calculatedThrough = loan.fecha_ultimo_calculo_interes || loan.fecha_desembolso;
  const periodsNotPosted = Math.floor(Math.max(0, dayDifference(asOf, calculatedThrough)) / 15);
  const unposted = accruedInterest(loanCapitalBalance(loan), Number(loan.tasa_interes || 0.05), periodsNotPosted);
  return Math.max(0, addMoney(addMoney(loan.interes_total || 0, unposted), -paid));
}

async function cacheWrite(name, value, userId = state.user?.id) {
  try { await storePut("cache", { key: cacheKey(name, userId), value, updated_at: new Date().toISOString() }); } catch { /* cache is a convenience; auth/RLS still protect server data */ }
}

async function cacheRead(name, userId = state.user?.id) {
  const key = cacheKey(name, userId);
  try {
    const database = await db();
    return await new Promise((resolve, reject) => {
      const request = database.transaction("cache", "readonly").objectStore("cache").get(key);
      request.onsuccess = () => resolve(request.result?.value ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch { return null; }
}

async function refreshPending() {
  try {
    state.pending = (await storeGetAll("queue"))
      .filter((item) => item.owner_id === state.user?.id)
      .sort((a, b) => String(queuedDate(a)).localeCompare(String(queuedDate(b))) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  } catch { state.pending = []; }
  if (state.session) renderShell();
}

function resetData() {
  state.cycles = []; state.people = []; state.loans = []; state.transactions = [];
  state.arqueos = []; state.gains = []; state.closures = []; state.shares = [];
  state.liquidity = null; state.expectedBalances = null; state.flow = []; state.loading = false;
  state.mustChangePassword = false;
}

function renderLogin(message = "", emailValue = state.user?.email || "", messageType = "error") {
  appScreen.classList.add("hidden");
  authScreen.classList.remove("hidden");
  authScreen.innerHTML = `
    <main class="safe-top safe-bottom flex min-h-screen items-center justify-center px-4 py-10">
      <section class="w-full max-w-md">
        <div class="mb-8 flex items-center gap-3">
          <img src="./icon.svg" class="h-12 w-12 rounded-2xl" alt="" />
          <div><h1 class="text-2xl font-extrabold text-ink">Mi Caja</h1></div>
        </div>
        <div class="card p-6 sm:p-8">
          <p class="text-sm font-semibold text-teal-700">Bienvenido</p>
          <h2 class="mt-1 text-2xl font-extrabold">Inicia sesión</h2>
          <p class="mt-2 text-sm leading-6 text-slate-500">Entra con tu correo y contraseña para ver la información de tu caja.</p>
          ${message ? `<div class="mt-5 rounded-xl px-4 py-3 text-sm ${messageType === "success" ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}" role="${messageType === "success" ? "status" : "alert"}">${h(message)}</div>` : ""}
          <form id="login-form" class="mt-6 space-y-4">
            <label class="field-label">Correo electrónico<input class="field" name="email" type="email" inputmode="email" autocomplete="username" required value="${h(emailValue)}" placeholder="tu@correo.com" /></label>
            <label class="field-label">Contraseña<input class="field" name="password" type="password" autocomplete="current-password" required /></label>
            <button class="btn-primary w-full" type="submit">Entrar a Mi Caja</button>
          </form>
          <button class="btn-quiet mt-3 w-full" type="button" data-action="request-password-reset">Olvidé mi contraseña</button>
          <div class="mt-5 border-t border-slate-100 pt-4 text-center">
            <button class="btn-secondary w-full" type="button" data-action="demo-login">Ver ejemplo con datos ficticios</button>
            <p class="mt-2 text-xs text-slate-400">El ejemplo no consulta ni modifica tu caja.</p>
          </div>
          <p class="mt-5 text-center text-xs leading-5 text-slate-400">Solo las personas autorizadas pueden entrar. Tus datos se consultan con tu sesión personal.</p>
        </div>
      </section>
    </main>`;
}

function renderPasswordResetRequest(message = "", emailValue = "", messageType = "error") {
  appScreen.classList.add("hidden");
  authScreen.classList.remove("hidden");
  authScreen.innerHTML = `
    <main class="safe-top safe-bottom flex min-h-screen items-center justify-center px-4 py-10">
      <section class="w-full max-w-md">
        <div class="mb-8 flex items-center gap-3"><img src="./icon.svg" class="h-12 w-12 rounded-2xl" alt="" /><div><h1 class="text-2xl font-extrabold text-ink">Mi Caja</h1></div></div>
        <div class="card p-6 sm:p-8">
          <p class="text-sm font-semibold text-teal-700">Recuperar acceso</p>
          <h2 class="mt-1 text-2xl font-extrabold">Olvidé mi contraseña</h2>
          <p class="mt-2 text-sm leading-6 text-slate-500">Escribe el correo de tu cuenta. Te enviaremos un enlace para crear una contraseña nueva.</p>
          ${message ? `<div class="mt-5 rounded-xl px-4 py-3 text-sm ${messageType === "success" ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}" role="${messageType === "success" ? "status" : "alert"}">${h(message)}</div>` : ""}
          <form id="password-reset-request-form" class="mt-6 space-y-4">
            <label class="field-label">Correo electrónico<input class="field" name="email" type="email" inputmode="email" autocomplete="email" required value="${h(emailValue)}" placeholder="tu@correo.com" /></label>
            <button class="btn-primary w-full" type="submit">Enviar enlace</button>
          </form>
          <button class="btn-quiet mt-3 w-full" type="button" data-action="back-to-login">Volver al inicio de sesión</button>
        </div>
      </section>
    </main>`;
}

function renderPasswordRecovery(message = "") {
  appScreen.classList.add("hidden");
  authScreen.classList.remove("hidden");
  authScreen.innerHTML = `
    <main class="safe-top safe-bottom flex min-h-screen items-center justify-center px-4 py-10">
      <section class="w-full max-w-md">
        <div class="mb-8 flex items-center gap-3"><img src="./icon.svg" class="h-12 w-12 rounded-2xl" alt="" /><div><h1 class="text-2xl font-extrabold text-ink">Mi Caja</h1></div></div>
        <div class="card p-6 sm:p-8">
          <p class="text-sm font-semibold text-teal-700">Recuperación segura</p>
          <h2 class="mt-1 text-2xl font-extrabold">Crea una contraseña nueva</h2>
          <p class="mt-2 text-sm leading-6 text-slate-500">Elige una contraseña de al menos 10 caracteres y confírmala para volver a entrar.</p>
          ${message ? `<div class="mt-5 rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-800" role="alert">${h(message)}</div>` : ""}
          <form id="password-recovery-form" class="mt-6 space-y-4">
            <label class="field-label">Nueva contraseña<input class="field" name="password" type="password" autocomplete="new-password" minlength="10" required placeholder="Al menos 10 caracteres" /></label>
            <label class="field-label">Repite la contraseña nueva<input class="field" name="confirm" type="password" autocomplete="new-password" minlength="10" required /></label>
            <button class="btn-primary w-full" type="submit">Guardar contraseña</button>
          </form>
        </div>
      </section>
    </main>`;
}

async function requestPasswordReset(emailValue) {
  const email = String(emailValue || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    renderPasswordResetRequest("Escribe un correo válido para enviarte el enlace.", email);
    requestAnimationFrame(() => authScreen.querySelector('[name="email"]')?.focus());
    return;
  }
  try {
    const redirectTo = `${window.location.origin}${window.location.pathname}`;
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
    if (error) {
      renderPasswordResetRequest(friendlyError(error), email);
      return;
    }
    renderPasswordResetRequest("Si el correo corresponde a una cuenta, enviaremos un enlace. Revisa también el correo no deseado.", email, "success");
  } catch (error) {
    renderPasswordResetRequest(friendlyError(error), email);
  }
}

async function submitPasswordRecovery(form) {
  const data = new FormData(form);
  const password = String(data.get("password") || "");
  const confirm = String(data.get("confirm") || "");
  if (password.length < 10) { renderPasswordRecovery("La contraseña debe tener al menos 10 caracteres."); return; }
  if (password !== confirm) { renderPasswordRecovery("Las contraseñas no coinciden."); return; }
  const button = form.querySelector('button[type="submit"]');
  if (button) { button.disabled = true; button.textContent = "Guardando…"; }
  const { data: result, error } = await supabase.auth.updateUser({ password });
  if (error) { renderPasswordRecovery(friendlyError(error)); return; }
  setPasswordRecovery(false);
  state.user = result.user;
  state.session = { ...state.session, user: result.user };
  await startSession(state.session);
}

function demoSeason(startYear) {
  const decemberFirst = `${startYear}-12-01`;
  const weekday = new Date(`${decemberFirst}T00:00:00Z`).getUTCDay();
  const start = addDays(decemberFirst, (6 - weekday + 7) % 7);
  const end = lastSaturdayOnOrBefore(`${startYear + 1}-11-30`);
  return { startYear, start, end, name: `Temporada ${startYear}–${startYear + 1}` };
}

function seedDemoData() {
  const cycleId = "demo-cycle-current";
  const personIds = { erick: "demo-person-erick", ana: "demo-person-ana", luisa: "demo-person-luisa", javier: "demo-person-javier" };
  const today = todayMx();
  const calendarYear = Number(today.slice(0, 4));
  const seasonYear = calendarYear - (Number(today.slice(5, 7)) === 12 ? 0 : 1);
  let activeDemoSeason = demoSeason(seasonYear);
  if (today > activeDemoSeason.end) activeDemoSeason = demoSeason(seasonYear + 1);
  const priorDemoSeason = demoSeason(activeDemoSeason.startYear - 1);
  const sampleSaturday = lastSaturdayOnOrBefore(today) < activeDemoSeason.start
    ? activeDemoSeason.start
    : lastSaturdayOnOrBefore(today) > activeDemoSeason.end ? activeDemoSeason.end : lastSaturdayOnOrBefore(today);
  const sampleWeek = (weeksBack) => {
    const candidate = addDays(sampleSaturday, -7 * weeksBack);
    return candidate < activeDemoSeason.start ? activeDemoSeason.start : candidate;
  };
  const currentSaturday = sampleWeek(0);
  const previousSaturday = sampleWeek(1);
  const fortnightSaturday = sampleWeek(2);
  const olderSaturday = sampleWeek(3);
  const erickLoanDate = sampleWeek(5);
  const anaLoanDate = sampleWeek(7);
  const javierLoanDate = sampleWeek(3);
  state.isDemo = true;
  state.user = { id: "demo-user-local-only", email: "admin@mi-caja-demo.local", user_metadata: { name: "Milo", must_change_password: false } };
  state.session = { user: state.user, demo: true };
  state.view = "inicio"; state.menuOpen = false; state.selectedCycleId = cycleId; state.selectedPersonId = null;
  state.collectionPersonId = null; state.collectionReturnView = "alertas"; state.pending = []; state.syncing = false; state.actionBusy = false;
  state.contactPhones = { [personIds.erick]: "5215550101001", [personIds.ana]: "5215550101002", [personIds.luisa]: "5215550101003", [personIds.javier]: "5215550101004" };
  state.missedWeeks = { [`${personIds.ana}:${currentSaturday}`]: true };
  const previousCycleId = "demo-cycle-previous";
  state.cycles = [
    { id: cycleId, owner_id: state.user.id, nombre: activeDemoSeason.name, fecha_inicio: activeDemoSeason.start, fecha_fin: activeDemoSeason.end, activo: true, saldo_inicial_efectivo: 0, saldo_inicial_transferencias: 0, reserva_minima: 0 },
    { id: previousCycleId, owner_id: state.user.id, nombre: priorDemoSeason.name, fecha_inicio: priorDemoSeason.start, fecha_fin: priorDemoSeason.end, activo: false, saldo_inicial_efectivo: 0, saldo_inicial_transferencias: 0, reserva_minima: 0 }
  ];
  state.people = [
    { id: personIds.erick, owner_id: state.user.id, nombre: "Erick Pardo", tipo: "socio", estatus: "activo", limite_credito: 0, frecuencia_aportacion: "quincenal" },
    { id: personIds.ana, owner_id: state.user.id, nombre: "Ana Torres", tipo: "socio", estatus: "activo", limite_credito: 0, frecuencia_aportacion: "semanal" },
    { id: personIds.luisa, owner_id: state.user.id, nombre: "Luisa Gómez", tipo: "socio", estatus: "activo", limite_credito: 0, frecuencia_aportacion: "semanal" },
    { id: personIds.javier, owner_id: state.user.id, nombre: "Javier Cruz", tipo: "externo", estatus: "activo", limite_credito: 3000 }
  ];
  state.loans = [
    { id: "demo-loan-erick", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.erick, capital_original: 2000, tasa_interes: 0.05, interes_total: 100, fecha_ultimo_calculo_interes: addDays(erickLoanDate, 15), estado: "activo", fecha_desembolso: erickLoanDate, fecha_vencimiento: currentSaturday, metodo_pago: "efectivo" },
    { id: "demo-loan-ana", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.ana, capital_original: 4000, tasa_interes: 0.05, interes_total: 400, fecha_ultimo_calculo_interes: addDays(anaLoanDate, 30), estado: "activo", fecha_desembolso: anaLoanDate, fecha_vencimiento: olderSaturday, metodo_pago: "transferencia" },
    { id: "demo-loan-javier", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.javier, capital_original: 1500, tasa_interes: 0.05, interes_total: 0, fecha_ultimo_calculo_interes: javierLoanDate, estado: "activo", fecha_desembolso: javierLoanDate, fecha_vencimiento: activeDemoSeason.end, metodo_pago: "efectivo" }
  ];
  state.transactions = [
    { id: "demo-tx-erick-savings", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.erick, tipo_movimiento: "ahorro_semanal", monto: 350, fecha_operacion: fortnightSaturday, metodo_pago: "efectivo", anulado: false, creado_at: `${fortnightSaturday}T12:00:00Z` },
    { id: "demo-tx-erick-loan", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.erick, prestamo_id: "demo-loan-erick", tipo_movimiento: "abono_prestamo", monto: 600, capital_aplicado: 500, interes_aplicado: 100, fecha_operacion: previousSaturday, metodo_pago: "transferencia", anulado: false, creado_at: `${previousSaturday}T12:00:00Z` },
    { id: "demo-tx-ana-old", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.ana, tipo_movimiento: "ahorro_semanal", monto: 250, fecha_operacion: olderSaturday, metodo_pago: "efectivo", anulado: false, creado_at: `${olderSaturday}T12:00:00Z` },
    { id: "demo-tx-ana-loan", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.ana, prestamo_id: "demo-loan-ana", tipo_movimiento: "abono_prestamo", monto: 400, capital_aplicado: 0, interes_aplicado: 400, fecha_operacion: previousSaturday, metodo_pago: "efectivo", anulado: false, creado_at: `${previousSaturday}T12:00:00Z` },
    { id: "demo-tx-luisa", owner_id: state.user.id, ciclo_id: cycleId, participante_id: personIds.luisa, tipo_movimiento: "ahorro_semanal", monto: 500, fecha_operacion: currentSaturday, metodo_pago: "transferencia", anulado: false, creado_at: `${currentSaturday}T12:00:00Z` }
  ];
  state.arqueos = []; state.gains = [{ ciclo_id: cycleId, utilidad_neta: 375 }, { ciclo_id: previousCycleId, utilidad_neta: 280 }];
  state.closures = [{ id: "demo-closure-previous", ciclo_id: previousCycleId, utilidad_neta: 280 }]; state.shares = [];
  state.liquidity = { liquidez_total: 5850, fecha: today }; state.expectedBalances = null; state.flow = []; state.refreshAt = new Date().toISOString();
  renderShell();
  toast("Modo de prueba activo. No se abrió ni modificó Supabase.", "success");
}

async function submitDemoLogin() {
  enteringDemo = true;
  try {
    const { error } = await supabase.auth.signOut({ scope: "local" });
    if (error) { renderLogin("No pudimos separar la sesión anterior para iniciar el modo de prueba."); return; }
    seedDemoData();
  } catch { renderLogin("No pudimos preparar el modo de prueba. Intenta otra vez."); }
  finally { enteringDemo = false; }
}

function resetDemoData() {
  if (!state.isDemo) return;
  seedDemoData();
  toast("Datos de prueba reiniciados.", "success");
}

function recordDemoCollection(items, person) {
  for (const item of items) {
    if (state.transactions.some((tx) => tx.id === item.id)) continue;
    const payload = item.payload;
    if (item.action === "income") {
      state.transactions.push({ id: item.id, ciclo_id: payload.p_ciclo_id, participante_id: person.id, tipo_movimiento: "ahorro_semanal", monto: payload.p_monto, fecha_operacion: payload.p_fecha_operacion, metodo_pago: payload.p_metodo_pago, anulado: false, creado_at: item.created_at });
      state.liquidity.liquidez_total = addMoney(state.liquidity.liquidez_total, payload.p_monto);
    } else {
      const loan = state.loans.find((row) => row.id === payload.p_prestamo_id);
      if (loan) accrueDemoLoanInterest(loan, payload.p_fecha_operacion);
      const interestPaid = Math.min(Number(payload.p_monto), loan ? loanInterestBalance(loan, payload.p_fecha_operacion) : 0);
      const capitalPaid = Math.max(0, Number(payload.p_monto) - interestPaid);
      state.transactions.push({ id: item.id, ciclo_id: payload.p_ciclo_id, participante_id: person.id, prestamo_id: payload.p_prestamo_id, tipo_movimiento: "abono_prestamo", monto: payload.p_monto, capital_aplicado: capitalPaid, interes_aplicado: interestPaid, fecha_operacion: payload.p_fecha_operacion, metodo_pago: payload.p_metodo_pago, anulado: false, creado_at: item.created_at });
      state.liquidity.liquidez_total = addMoney(state.liquidity.liquidez_total, payload.p_monto);
      const gain = state.gains.find((row) => row.ciclo_id === payload.p_ciclo_id);
      if (gain) gain.utilidad_neta = addMoney(gain.utilidad_neta, interestPaid);
    }
  }
  state.transactions.sort((a, b) => String(b.fecha_operacion).localeCompare(String(a.fecha_operacion)));
  toast("Registro agregado a los datos de prueba. Supabase no recibió ningún cambio.", "success");
  renderShell();
}

function recordDemoLoan(payload, person) {
  if (state.loans.some((row) => row.id === payload.p_id)) return;
  state.loans.unshift({ id: payload.p_id, owner_id: state.user.id, ciclo_id: payload.p_ciclo_id, participante_id: person.id, capital_original: payload.p_capital, tasa_interes: 0.05, interes_total: 0, fecha_ultimo_calculo_interes: payload.p_fecha_desembolso, estado: "activo", fecha_desembolso: payload.p_fecha_desembolso, fecha_vencimiento: selectedCycle().fecha_fin, metodo_pago: payload.p_metodo_pago });
  state.transactions.unshift({ id: `demo-loan-tx-${payload.p_id}`, owner_id: state.user.id, ciclo_id: payload.p_ciclo_id, participante_id: person.id, tipo_movimiento: "desembolso_prestamo", monto: payload.p_capital, fecha_operacion: payload.p_fecha_desembolso, metodo_pago: payload.p_metodo_pago, anulado: false, creado_at: new Date().toISOString() });
  state.liquidity.liquidez_total = Math.max(0, Number(state.liquidity.liquidez_total) - Number(payload.p_capital));
  toast("Préstamo creado solo en los datos de prueba. Supabase no recibió cambios.", "success");
  renderShell();
}

function renderPasswordChange(message = "") {
  appScreen.classList.add("hidden");
  authScreen.classList.remove("hidden");
  authScreen.innerHTML = `
    <main class="safe-top safe-bottom flex min-h-screen items-center justify-center px-4 py-10">
      <section class="w-full max-w-md">
        <div class="mb-8 flex items-center gap-3"><img src="./icon.svg" class="h-12 w-12 rounded-2xl" alt="" /><div><h1 class="text-2xl font-extrabold">Mi Caja</h1></div></div>
        <div class="card p-6 sm:p-8">
          <span class="badge badge-amber">Paso necesario</span>
          <h2 class="mt-4 text-2xl font-extrabold">Crea tu contraseña personal</h2>
          <p class="mt-2 text-sm leading-6 text-slate-500">Antes de entrar, cambia la contraseña temporal por una que solo tú conozcas.</p>
          ${message ? `<div class="mt-5 rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-800" role="alert">${h(message)}</div>` : ""}
          <form id="password-form" class="mt-6 space-y-4">
            <label class="field-label">Contraseña temporal actual<input class="field" name="current" type="password" autocomplete="current-password" required /></label>
            <label class="field-label">Nueva contraseña<input class="field" name="password" type="password" autocomplete="new-password" minlength="10" required placeholder="Al menos 10 caracteres" /></label>
            <label class="field-label">Repite la contraseña nueva<input class="field" name="confirm" type="password" autocomplete="new-password" minlength="10" required /></label>
            <button class="btn-primary w-full" type="submit">Guardar y continuar</button>
          </form>
          <button data-action="logout" class="btn-quiet mt-4 w-full">Salir de esta cuenta</button>
        </div>
      </section>
    </main>`;
}

function icon(name, size = 20) {
  const paths = {
    home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    people: '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM20 8v6M23 11h-6"/>',
    wallet: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18M16 15h2"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9a7 7 0 0 1 12-2L20 12M4 12l2.4 5a7 7 0 0 0 12-2"/>',
    wifi: '<path d="M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
    logout: '<path d="M10 17l5-5-5-5M15 12H3M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/>',
    message: '<path d="M21 11.5a8.5 8.5 0 0 1-12.7 7.4L3 20l1.1-4.2A8.5 8.5 0 1 1 21 11.5Z"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    edit: '<path d="m16 4 4 4M5 19l4-.8L19 8a2.1 2.1 0 0 0-3-3l-10 10L5 19z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
    hand: '<path d="M8 12V5a2 2 0 0 1 4 0v6-7a2 2 0 0 1 4 0v8-6a2 2 0 0 1 4 0v8c0 4-3 7-7 7h-1c-2 0-3-1-4-2l-4-4a2 2 0 0 1 3-3l2 2"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>'
  };
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.home}</svg>`;
}

function selectedCycle() {
  const available = state.cycles.filter((cycle) => cycle.activo);
  return available.find((cycle) => cycle.id === state.selectedCycleId) || available[0] || null;
}

function loadLocalPreferences() {
  try {
    const key = `mi-caja-preferencias-v1:${state.user?.id || "signed-out"}`;
    const value = JSON.parse(localStorage.getItem(key) || "{}");
    state.missedWeeks = value.missedWeeks || {};
  } catch { state.missedWeeks = {}; }
}

function saveLocalPreferences() {
  if (!state.user || state.isDemo) return;
  try { localStorage.setItem(`mi-caja-preferencias-v1:${state.user.id}`, JSON.stringify({ missedWeeks: state.missedWeeks })); }
  catch { toast("No pudimos guardar las preferencias en este teléfono.", "error"); }
}

function contactFrequency(person) {
  return person?.frecuencia_aportacion === "quincenal" ? "fortnightly" : "weekly";
}

function frequencyLabel(person) {
  return contactFrequency(person) === "fortnightly" ? "Quincenal" : "Semanal";
}

async function updateContactFrequency(personId, frequency) {
  const person = state.people.find((row) => row.id === personId);
  if (!person || person.tipo !== "socio" || !["semanal", "quincenal"].includes(frequency)) {
    toast("No pudimos guardar ese tipo de nómina. Elige semanal o quincenal.", "error");
    renderShell();
    return;
  }
  if (state.frequencySavingId === personId) return;
  if (state.isDemo) {
    person.frecuencia_aportacion = frequency;
    state.frequencyEditorPersonId = null;
    renderShell();
    toast("Tipo de nómina actualizado en los datos de prueba.", "success");
    return;
  }
  if (!isOnline()) {
    toast("Conéctate a internet para actualizar el tipo de nómina del socio.", "error");
    renderShell();
    return;
  }
  state.frequencySavingId = personId;
  renderShell();
  try {
    const { data, error } = await supabase.rpc("actualizar_frecuencia_aportacion", {
      p_participante_id: personId,
      p_frecuencia: frequency
    });
    if (error) throw error;
    if (data !== frequency) throw new Error("Supabase no confirmó el cambio de frecuencia.");
    person.frecuencia_aportacion = frequency;
    person.frecuencia_efectiva_desde = todayMx();
    state.frequencyEditorPersonId = null;
    toast("Tipo de nómina actualizado.", "success");
  } catch (error) {
    toast(friendlyError(error), "error");
  } finally {
    state.frequencySavingId = null;
    renderShell();
  }
}

function setMissedWeek(personId, saturday, missed) {
  const key = `${personId}:${saturday}`;
  if (missed) state.missedWeeks[key] = true;
  else delete state.missedWeeks[key];
  saveLocalPreferences();
}

function missedWeek(personId, saturday) { return Boolean(state.missedWeeks[`${personId}:${saturday}`]); }

function cycleName(cycle) { return cycle?.nombre || "Sin caja"; }
function participantName(id) { return state.people.find((person) => person.id === id)?.nombre || "Sin persona"; }
function activePeople() { return state.people.filter((person) => person.estatus !== "inactivo"); }
function loanBalance(loan, asOf = todayMx()) {
  return Math.max(0, addMoney(loanCapitalBalance(loan), loanInterestBalance(loan, asOf)));
}

function loanCapitalBalance(loan) {
  const paidCapital = sumMoney(state.transactions.filter((transaction) => transaction.prestamo_id === loan.id && transaction.tipo_movimiento === "abono_prestamo" && !transaction.anulado), (payment) => payment.capital_aplicado);
  return Math.max(0, addMoney(loan.capital_original || 0, -paidCapital));
}

function lastLoanPaymentDate(loan) {
  return state.transactions.filter((tx) => tx.prestamo_id === loan.id && tx.tipo_movimiento === "abono_prestamo" && !tx.anulado)
    .reduce((latest, tx) => String(tx.fecha_operacion) > latest ? String(tx.fecha_operacion) : latest, "");
}

function nextSaturday(value = todayMx()) {
  const day = new Date(`${value}T00:00:00Z`).getUTCDay();
  return addDays(value, (6 - day + 7) % 7);
}

function savingsWeekRange(cycle, date = todayMx()) {
  const saturday = nextSaturday(date);
  const end = cycle?.fecha_fin && saturday > cycle.fecha_fin ? cycle.fecha_fin : saturday;
  const start = cycle?.fecha_inicio && addDays(end, -6) < cycle.fecha_inicio ? cycle.fecha_inicio : addDays(end, -6);
  return { start, end };
}

function participantDues(person, cycle = selectedCycle()) {
  const frequency = contactFrequency(person);
  if (!person || !cycle) return { person, loans: [], loanTotal: 0, interest: 0, savingsPending: false, type: "", frequency, daysLate: 0, overdueCount: 0 };
  const loans = openLoans(cycle.id).filter((loan) => loan.participante_id === person.id);
  const loanTotal = sumMoney(loans, (loan) => loanBalance(loan));
  const interest = sumMoney(loans, (loan) => loanInterestBalance(loan));
  const today = todayMx();
  const contribution = person.tipo === "socio" && cycle.activo && today >= cycle.fecha_inicio && today <= cycle.fecha_fin
    ? contributionPeriods(person, cycle, today) : { period: null, overdueCount: 0 };
  const savingsPending = Boolean(contribution.period);
  const periodStart = contribution.period?.start || null;
  const periodEnd = contribution.period?.end || null;
  const daysLate = periodEnd && periodEnd < today ? dayDifference(today, periodEnd) : 0;
  const hasLoan = loanTotal > 0.01;
  const type = savingsPending && hasLoan ? "Caja y réditos" : savingsPending ? "Caja de ahorro" : hasLoan ? "Réditos" : "";
  return { person, loans, loanTotal, interest, savingsPending, type, week: { start: periodStart, end: periodEnd }, daysLate, overdueCount: contribution.overdueCount, frequency };
}

function contributionPeriods(person, cycle, today = todayMx()) {
  if (!person || person.tipo !== "socio" || !cycle) return { period: null, overdueCount: 0 };
  const effectiveDate = person.frecuencia_efectiva_desde || cycle.fecha_inicio;
  const anchor = effectiveDate > cycle.fecha_inicio ? effectiveDate : cycle.fecha_inicio;
  if (anchor > cycle.fecha_fin) return { period: null, overdueCount: 0 };
  const periods = [];
  const addPeriod = (start, end) => {
    if (start > cycle.fecha_fin || start > end) return;
    const boundedEnd = end > cycle.fecha_fin ? cycle.fecha_fin : end;
    const paid = state.transactions.some((tx) => tx.ciclo_id === cycle.id && tx.participante_id === person.id
      && tx.tipo_movimiento === "ahorro_semanal" && !tx.anulado
      && tx.fecha_operacion >= start && tx.fecha_operacion <= boundedEnd);
    periods.push({ start, end: boundedEnd, paid });
  };

  if (contactFrequency(person) === "fortnightly") {
    const [startYear, startMonth] = anchor.slice(0, 7).split("-").map(Number);
    const [endYear, endMonth] = cycle.fecha_fin.slice(0, 7).split("-").map(Number);
    const firstMonth = startYear * 12 + startMonth - 1;
    const lastMonth = endYear * 12 + endMonth - 1;
    for (let index = firstMonth; index <= lastMonth; index += 1) {
      const year = Math.floor(index / 12);
      const month = index % 12 + 1;
      const ym = `${year}-${String(month).padStart(2, "0")}`;
      const firstStart = anchor > `${ym}-01` ? anchor : `${ym}-01`;
      const secondStart = anchor > `${ym}-16` ? anchor : `${ym}-16`;
      addPeriod(firstStart, `${ym}-15`);
      addPeriod(secondStart, monthLastDay(`${ym}-01`));
    }
  } else {
    let start = anchor;
    let end = addDays(start, 7);
    // A weekly cut lands seven days after the period opens, matching Saturday-to-Saturday seasons.
    while (start <= cycle.fecha_fin) {
      addPeriod(start, end);
      start = addDays(end, 1);
      end = addDays(end, 7);
    }
  }

  const overdue = periods.filter((period) => !period.paid && period.end < today);
  const current = periods.find((period) => !period.paid && period.start <= today && today <= period.end);
  return { period: overdue[0] || current || null, overdueCount: overdue.length };
}

function collectablePeople(cycle = selectedCycle()) {
  return state.people.filter((person) => person.estatus !== "inactivo")
    .map((person) => participantDues(person, cycle))
    .filter((due) => due.savingsPending || due.loanTotal > 0.01);
}

function contactCalendar(person, cycle) {
  if (!person || !cycle) return "";
  const latest = todayMx() < cycle.fecha_fin ? todayMx() : cycle.fecha_fin;
  const weeks = [];
  let saturday = isSaturday(cycle.fecha_inicio) ? cycle.fecha_inicio : nextSaturday(cycle.fecha_inicio);
  for (; saturday <= latest; saturday = addDays(saturday, 7)) {
    const start = saturday === cycle.fecha_inicio ? cycle.fecha_inicio : addDays(saturday, -6);
    const contributions = state.transactions.filter((tx) => tx.ciclo_id === cycle.id && tx.participante_id === person.id && tx.tipo_movimiento === "ahorro_semanal" && !tx.anulado && tx.fecha_operacion >= start && tx.fecha_operacion <= saturday);
    const loanPayments = state.transactions.filter((tx) => tx.ciclo_id === cycle.id && tx.participante_id === person.id && tx.tipo_movimiento === "abono_prestamo" && !tx.anulado && tx.fecha_operacion >= start && tx.fecha_operacion <= saturday);
    const amount = sumMoney(contributions, (tx) => tx.monto);
    const loanAmount = sumMoney(loanPayments, (tx) => tx.monto);
    const marked = missedWeek(person.id, saturday);
    const classes = [amount > 0 ? "week-savings" : "", loanAmount > 0 ? "week-loan" : "", marked && amount <= 0 ? "week-missed" : ""].filter(Boolean).join(" ");
    weeks.push(`<button class="mini-week ${classes}" data-action="calendar-week" data-cycle="${h(cycle.id)}" data-saturday="${saturday}" title="${dateText(saturday)} · Caja ${money(amount)} · Préstamos ${money(loanAmount)}"><span>${new Date(`${saturday}T12:00:00Z`).getUTCDate()}</span></button>`);
  }
  const groups = new Map();
  for (let index = 0; index < weeks.length; index += 1) {
    const saturdayDate = isSaturday(cycle.fecha_inicio) ? addDays(cycle.fecha_inicio, index * 7) : addDays(nextSaturday(cycle.fecha_inicio), index * 7);
    const key = saturdayDate.slice(0, 7);
    groups.set(key, [...(groups.get(key) || []), weeks[index]]);
  }
  return `<section class="calendar-panel mt-4"><div class="flex items-start justify-between gap-3"><div><h4 class="font-extrabold">Calendario de aportaciones</h4><p class="mt-1 text-sm text-slate-500">Verde: ahorro · dorado: pago de préstamo. Toca una semana para ver el detalle.</p></div><button class="btn-quiet" data-action="close-calendar">Cerrar</button></div><div class="month-heatmap mt-3">${[...groups.entries()].reverse().map(([month, cells]) => `<section class="month-card"><h5>${new Intl.DateTimeFormat("es-MX", { month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`))}</h5><div class="mini-week-grid">${cells.join("")}</div></section>`).join("") || `<p class="text-sm text-slate-500">Todavía no hay semanas para mostrar.</p>`}</div></section>`;
}

function alertCount() { return collectablePeople().length + blockedQueueCount(); }

function queueCount() { return state.pending.filter((item) => item.status === "pending" || item.status === "blocked").length; }
function blockedQueueCount() { return state.pending.filter((item) => item.status === "blocked").length; }
function queuedLabel(item) { return item.action === "loan" ? "Préstamo" : item.action === "income" ? "Ingreso a caja" : (movementLabels[item.payload.p_tipo_movimiento] || item.payload.p_tipo_movimiento); }
function queuedAmount(item) { return item.action === "loan" ? item.payload.p_capital : item.payload.p_monto; }
function queuedDate(item) { return item.action === "loan" ? item.payload.p_fecha_desembolso : item.payload.p_fecha_operacion; }
function nextQueuedAt() {
  const previous = state.pending.reduce((latest, item) => Math.max(latest, Date.parse(item.created_at) || 0), 0);
  return new Date(Math.max(Date.now(), previous + 1)).toISOString();
}

function queueErrorText(item) {
  if (/p_id ya fue usado/i.test(String(item.last_error || ""))) return "Supabase ya guarda otro movimiento con este folio. Este intento no se aplicó. Revisa el historial; si el registro guardado es el correcto, puedes quitar esta copia pendiente del teléfono.";
  if (item.status !== "blocked" && item.last_error) return "No se confirmó el resultado por la conexión. Se reintentará con el mismo folio y los mismos datos para evitar duplicados.";
  return friendlyError(item.last_error);
}

function renderQueueEntry(item) {
  const payload = item.payload;
  const blocked = item.status === "blocked";
  const conflict = /p_id ya fue usado/i.test(String(item.last_error || ""));
  const cycleLoans = state.loans.filter((loan) => loan.ciclo_id === payload.p_ciclo_id);
  const selectedLoan = cycleLoans.find((loan) => loan.id === payload.p_prestamo_id);
  const loanOptions = cycleLoans.map((loan) => `<option value="${h(loan.id)}" data-person="${h(loan.participante_id)}" ${loan.id === payload.p_prestamo_id ? "selected" : ""}>${h(participantName(loan.participante_id))} · ${money(loanBalance(loan))} pendiente</option>`).join("");
  const selectedPerson = state.people.find((person) => person.id === payload.p_participante_id) || state.people.find((person) => person.id === selectedLoan?.participante_id);
  const peopleOptions = activePeople().map((person) => `<option value="${h(person.id)}" ${person.id === selectedPerson?.id ? "selected" : ""}>${h(person.nombre)} · ${person.tipo === "socio" ? "socio" : "externo"}</option>`).join("");
  const incomePeopleOptions = state.people.filter((person) => person.tipo === "socio" && person.estatus === "activo").map((person) => `<option value="${h(person.id)}" ${person.id === selectedPerson?.id ? "selected" : ""}>${h(person.nombre)}</option>`).join("");
  const movementOptions = ["ahorro_semanal", "abono_prestamo", "pago_multa", "retiro_caja", "gasto", "ajuste_ingreso", "ajuste_egreso"].map((kind) => `<option value="${kind}" ${kind === payload.p_tipo_movimiento ? "selected" : ""}>${movementLabels[kind]}</option>`).join("");
  const correction = !blocked || conflict ? "" : item.action === "loan" ? `
    <details class="mt-3 rounded-xl bg-slate-50 p-3"><summary class="cursor-pointer text-sm font-bold text-teal-800">Corregir datos y reenviar</summary>
      <form class="mt-3 grid gap-3" data-queue-correction="${h(item.id)}">
        <label class="field-label">Persona<select class="field" name="participant_id" required>${peopleOptions}</select></label>
        <label class="field-label">Capital<input class="field" name="capital" type="number" inputmode="decimal" min="0.01" max="${MAX_DB_AMOUNT}" step="0.01" value="${h(payload.p_capital)}" required /></label>
        <label class="field-label">Fecha de entrega<input class="field" name="date" type="date" max="${todayMx()}" value="${h(payload.p_fecha_desembolso)}" required /></label>
        <label class="field-label">Forma de pago<select class="field" name="method" required><option value="efectivo" ${payload.p_metodo_pago === "efectivo" ? "selected" : ""}>Efectivo</option><option value="transferencia" ${payload.p_metodo_pago === "transferencia" ? "selected" : ""}>Transferencia</option></select></label>
        <label class="field-label">Nota<input class="field" name="note" maxlength="1000" value="${h(payload.p_nota || "")}" /></label>
        <p class="text-xs leading-5 text-slate-500">El pago debe quedar liquidado antes de entregar la caja. El folio se conservará.</p>
        <button class="btn-primary w-full" type="submit">Guardar corrección y reenviar</button>
      </form>
    </details>` : item.action === "income" ? `
    <details class="mt-3 rounded-xl bg-slate-50 p-3"><summary class="cursor-pointer text-sm font-bold text-teal-800">Corregir datos y reenviar</summary>
      <form class="mt-3 grid gap-3" data-queue-correction="${h(item.id)}">
        <label class="field-label">Socio<select class="field" name="participant_id" required>${incomePeopleOptions}</select></label>
        <label class="field-label">Cantidad<input class="field" name="amount" type="number" inputmode="decimal" min="0.01" max="${MAX_DB_AMOUNT}" step="0.01" value="${h(payload.p_monto)}" required /></label>
        <label class="field-label">Fecha de aportación<input class="field" name="date" type="date" max="${todayMx()}" value="${h(payload.p_fecha_operacion)}" required /></label>
        <label class="field-label">Forma de entrega<select class="field" name="method" required><option value="efectivo" ${payload.p_metodo_pago === "efectivo" ? "selected" : ""}>Efectivo</option><option value="transferencia" ${payload.p_metodo_pago === "transferencia" ? "selected" : ""}>Transferencia</option></select></label>
        <label class="field-label">Nota<input class="field" name="note" maxlength="1000" value="${h(payload.p_nota || "")}" /></label>
        <p class="text-xs leading-5 text-slate-500">La fecha puede ser cualquier día dentro de la caja. El folio se conservará.</p>
        <button class="btn-primary w-full" type="submit">Guardar corrección y reenviar</button>
      </form>
    </details>` : `
    <details class="mt-3 rounded-xl bg-slate-50 p-3"><summary class="cursor-pointer text-sm font-bold text-teal-800">Corregir datos y reenviar</summary>
      <form class="mt-3 grid gap-3" data-queue-correction="${h(item.id)}">
        <label class="field-label">Tipo de movimiento<select class="field" name="kind" required>${movementOptions}</select></label>
        <label class="field-label">Persona<select class="field" name="participant_id"><option value="">No aplica</option>${peopleOptions}</select></label>
        <label class="field-label">Préstamo relacionado<select class="field" name="loan_id"><option value="">No aplica</option>${loanOptions}</select></label>
        <label class="field-label">Monto<input class="field" name="amount" type="number" inputmode="decimal" min="0.01" max="${MAX_DB_AMOUNT}" step="0.01" value="${h(payload.p_monto)}" required /></label>
        <label class="field-label">Fecha<input class="field" name="date" type="date" max="${todayMx()}" value="${h(payload.p_fecha_operacion)}" required /></label>
        <label class="field-label">Forma de pago<select class="field" name="method" required><option value="efectivo" ${payload.p_metodo_pago === "efectivo" ? "selected" : ""}>Efectivo</option><option value="transferencia" ${payload.p_metodo_pago === "transferencia" ? "selected" : ""}>Transferencia</option></select></label>
        <label class="field-label">Nota<input class="field" name="note" maxlength="1000" value="${h(payload.p_nota || "")}" /></label>
        <p class="text-xs leading-5 text-slate-500">El folio se conservará. Si eliges un abono, selecciona también el préstamo correcto. Los datos se vuelven a validar antes de enviarse.</p>
        <button class="btn-primary w-full" type="submit">Guardar corrección y reenviar</button>
      </form>
    </details>`;
  const actions = blocked ? `<div class="mt-2 flex flex-wrap gap-2">${conflict ? `<button class="btn-quiet px-2 py-1 text-xs text-rose-700" data-action="discard-queue" data-id="${h(item.id)}">Quitar esta copia del teléfono</button>` : `<button class="btn-quiet px-2 py-1 text-xs" data-action="retry-queue" data-id="${h(item.id)}">Reintentar igual</button><button class="btn-quiet px-2 py-1 text-xs text-rose-700" data-action="discard-queue" data-id="${h(item.id)}">Descartar del teléfono</button>`}</div>${correction}` : `<p class="mt-2 text-xs text-slate-500">Se volverá a enviar automáticamente al recuperar conexión.</p>`;
  return `<article class="rounded-xl border ${blocked ? "border-rose-200 bg-rose-50/40" : "border-slate-100"} p-3"><div class="flex items-start justify-between gap-2"><div><p class="text-sm font-bold">${h(queuedLabel(item))}</p><p class="text-xs text-slate-500">${dateText(queuedDate(item))} · ${money(queuedAmount(item))}</p><p class="mt-1 text-[11px] text-slate-400">Folio: ${h(payload.p_id)}</p></div><span class="badge ${blocked ? "badge-red" : "badge-amber"}">${blocked ? "Falló · requiere revisión" : "En espera"}</span></div>${item.last_error ? `<p class="mt-2 text-sm ${blocked ? "font-semibold text-rose-800" : "text-amber-800"}">${h(queueErrorText(item))}</p>` : ""}${actions}</article>`;
}

function renderShell() {
  if ((!state.session || !state.user || !state.accessConfirmed) && !state.isDemo) return;
  if (!state.isDemo && state.mustChangePassword) { renderPasswordChange(); return; }
  authScreen.classList.add("hidden");
  appScreen.classList.remove("hidden");
  const navItems = [["inicio", "Resumen", "home"], ["alertas", "Pendientes", "bell"], ["prestamos", "Préstamos", "wallet"], ["personas", "Contactos", "people"]];
  const pending = queueCount();
  const alerts = alertCount();
  const greetingName = h(firstName() || "bienvenido");
  const lastRefreshLabel = state.refreshAt ? new Intl.DateTimeFormat("es-MX", { dateStyle: "medium", timeStyle: "short" }).format(new Date(state.refreshAt)) : "";
  const headerAction = state.view === "personas"
    ? `<button data-action="toggle-person-form" class="btn-primary header-add">${icon("plus", 17)} ${state.showPersonForm ? "Cancelar" : "Agregar"}</button>`
    : state.view === "prestamos"
      ? `<button data-action="toggle-loan-form" class="btn-primary header-add">${icon("plus", 17)} ${state.showLoanForm ? "Cancelar" : "Agregar"}</button>`
      : `<button data-action="navigate" data-view="alertas" class="icon-button alert-button" aria-label="Pendientes">${icon("bell", 21)}${alerts ? `<span class="alert-count">${alerts > 99 ? "99+" : alerts}</span>` : ""}</button>`;
  const top = `
    <header class="app-header safe-top sticky top-0 z-30 ${state.isDemo ? "demo-header" : ""}">
      <div class="mx-auto flex max-w-4xl items-center justify-between gap-2 px-4 py-3 sm:px-6">
        <div class="flex min-w-0 items-center gap-3"><button class="icon-button" data-action="toggle-menu" aria-label="Abrir perfil e historial">${icon("menu", 21)}</button><div class="min-w-0"><p class="truncate text-base font-extrabold leading-5 text-forest-900">Hola, ${greetingName}, bienvenido,</p><p class="text-sm leading-5 text-slate-600">¿qué quieres hacer hoy?</p><p class="truncate text-[11px] font-semibold text-forest-700">${h(selectedCycle()?.nombre || "La primera temporada se abrirá sola")}</p></div></div>
        <div class="flex shrink-0 items-center gap-2">
          ${pending && isOnline() ? `<button data-action="sync" class="icon-button hidden sm:inline-flex" aria-label="Enviar movimientos pendientes" ${state.syncing ? "disabled" : ""}>${icon("refresh", 18)}</button>` : ""}
          ${headerAction}
        </div>
      </div>
    </header>`;
  const drawer = state.menuOpen ? `<div class="drawer-backdrop" data-drawer-backdrop><aside class="drawer-panel safe-top safe-bottom" data-drawer="true">
    <div class="flex items-center justify-between"><div><p class="text-xs font-bold uppercase tracking-wide text-forest-700">Mi Caja</p><h2 class="text-xl font-extrabold">Tu cuenta</h2></div><button class="icon-button" data-action="close-menu" aria-label="Cerrar menú">${icon("close", 19)}</button></div>
    <div class="profile-user-card mt-4"><span class="profile-avatar">${h((firstName() || "M").slice(0, 1))}</span><span class="min-w-0"><strong class="block text-lg">${h(firstName() || "Cuenta activa")}</strong><span class="block break-all text-sm text-white/75">${h(state.user.email || "Cuenta activa")}</span></span></div>
    <button class="menu-link mt-5 w-full" data-action="navigate" data-view="calendario"><span>${icon("calendar", 19)}<span>Calendario de la caja</span></span>${icon("arrow", 17)}</button>
    <button class="menu-link mt-3 w-full" data-action="navigate" data-view="temporadas"><span>${icon("calendar", 19)}<span>Historial de cajas</span></span><span class="badge badge-green">${state.cycles.length}</span></button>
    ${renderYearHistory()}
    ${selectedCycle()?.activo && selectedCycle().fecha_fin <= todayMx() ? `<button class="btn-secondary mt-3 w-full" data-action="navigate" data-view="temporadas">Entregar temporada</button>` : ""}
    <section class="profile-section mt-5">${state.isDemo ? `<div class="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">El cambio de contraseña no está disponible en datos de prueba.</div>` : `<h3 class="font-extrabold">Cambiar contraseña</h3><form id="profile-password-form" class="mt-3 space-y-3"><label class="field-label">Contraseña actual<input class="field" name="current" type="password" autocomplete="current-password" required /></label><label class="field-label">Nueva contraseña<input class="field" name="password" type="password" autocomplete="new-password" minlength="10" required /></label><label class="field-label">Repite la nueva contraseña<input class="field" name="confirm" type="password" autocomplete="new-password" minlength="10" required /></label><button class="btn-secondary w-full" type="submit">Guardar contraseña</button></form>`}<button data-action="logout" class="btn-quiet mt-3 w-full text-rose-700">${icon("logout", 17)} ${state.isDemo ? "Salir del modo de prueba" : "Cerrar sesión"}</button></section>
  </aside></div>` : "";
  const page = `
    <div class="mx-auto min-h-[calc(100vh-66px)] max-w-4xl">
      <main class="min-w-0 px-4 pb-28 pt-4 sm:px-6 sm:pt-6">
        ${state.view !== "inicio" ? `<div class="mb-4 flex items-center justify-between gap-3"><h1 class="text-xl font-extrabold text-forest-900 sm:text-2xl">${viewNames[state.view]}</h1>${state.view !== "personas" && !isOnline() ? `<span class="badge badge-amber">Sin conexión</span>` : ""}</div>` : ""}
        ${!isOnline() ? `<div class="info-banner mb-4" role="status">Sin internet. Los datos de la caja pueden estar desactualizados${lastRefreshLabel ? `; última actualización ${h(lastRefreshLabel)}` : ""}. Los movimientos se guardan en este teléfono y se enviarán cuando vuelva la conexión.</div>` : ""}
        ${state.isDemo ? `<div class="demo-ribbon" role="status">MODO SIMULACIÓN · Datos de prueba <button class="btn-quiet" data-action="reset-demo">Reiniciar datos</button></div>` : pending && state.view !== "inicio" ? `<div class="info-banner mb-4 flex flex-wrap items-center justify-between gap-2"><p><strong>${pending} movimiento${pending === 1 ? "" : "s"}</strong> guardado${pending === 1 ? "" : "s"} en este teléfono.${blockedQueueCount() ? ` ${blockedQueueCount()} necesita${blockedQueueCount() === 1 ? "" : "n"} revisión.` : ""}</p><button data-action="sync" class="btn-secondary px-3 py-2" ${!isOnline() || state.syncing ? "disabled" : ""}>${icon("refresh", 16)} Enviar</button></div>` : ""}
        <section id="view-content">${renderView()}</section>
      </main>
      <nav class="bottom-nav safe-bottom fixed inset-x-0 bottom-0 z-40" aria-label="Navegación principal">${navItems.map(([key, label, iconName]) => `<button data-action="navigate" data-view="${key}" class="bottom-nav-item ${state.view === key ? "active" : ""}" ${state.view === key ? 'aria-current="page"' : ""}>${icon(iconName, 20)}<span>${label}</span></button>`).join("")}</nav>
    </div>`;
  appScreen.innerHTML = `${top}${page}${drawer}`;
}

function renderYearHistory() {
  const groups = new Map();
  for (const cycle of state.cycles) {
    const year = String(cycle.fecha_inicio || "").slice(0, 4) || "Otros";
    const gain = Number(state.gains.find((row) => row.ciclo_id === cycle.id)?.utilidad_neta || 0);
    const group = groups.get(year) || { count: 0, gains: 0, entries: [] };
    group.count += 1; group.gains += gain; group.entries.push({ cycle, gain }); groups.set(year, group);
  }
  const ascending = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const previousGains = new Map();
  ascending.forEach(([year, group], index) => previousGains.set(year, index ? group.gains - ascending[index - 1][1].gains : null));
  const years = ascending.reverse();
  const totalCount = state.cycles.length;
  return `<section class="history-peek mt-4"><p class="text-sm font-bold text-forest-900">${totalCount} caja${totalCount === 1 ? "" : "s"} guardada${totalCount === 1 ? "" : "s"}</p>${years.length ? years.slice(0, 2).map(([year, group]) => { const change = previousGains.get(year); const trend = change === null ? "Primera temporada" : change > 0 ? `Subieron ${money(change)} frente al año anterior` : change < 0 ? `Bajaron ${money(Math.abs(change))} frente al año anterior` : "Se mantuvieron igual"; return `<div class="mt-3 border-t border-slate-100 pt-3"><div class="flex justify-between gap-3"><p class="font-semibold">${h(year)} · ${group.count} caja${group.count === 1 ? "" : "s"}</p><p class="font-bold">${money(group.gains)}</p></div><p class="mt-1 text-sm text-slate-500">Ganancias: ${trend}</p></div>`; }).join("") : `<p class="mt-1 text-sm text-slate-500">Las cajas de otros años aparecerán aquí.</p>`}<button class="btn-quiet mt-3 w-full" data-action="navigate" data-view="temporadas">Ver historial completo</button></section>`;
}

function emptyState(message) { return `<div class="empty">${h(message)}</div>`; }

function statCard(title, value, hint, iconName, tone = "teal") {
  const color = tone === "blue" ? "bg-blue-50 text-blue-700" : tone === "amber" ? "bg-amber-50 text-amber-700" : "bg-teal-50 text-teal-700";
  return `<article class="card"><div class="flex items-start justify-between gap-3"><div><p class="text-sm font-semibold text-slate-500">${title}</p><p class="mt-2 text-2xl font-extrabold tracking-tight">${value}</p><p class="mt-1 text-xs text-slate-400">${hint}</p></div><span class="rounded-xl ${color} p-3">${icon(iconName,21)}</span></div></article>`;
}

function renderDashboard() {
  const cycle = selectedCycle();
  const gains = state.gains.find((item) => item.ciclo_id === cycle?.id);
  const liveLoans = openLoans(cycle?.id);
  const loaned = sumMoney(liveLoans, (loan) => loanCapitalBalance(loan));
  const interestLeft = sumMoney(liveLoans, (loan) => loanInterestBalance(loan));
  const available = Number(state.liquidity?.liquidez_total || 0);
  const generalTotal = addMoney(available, loaned);
  const loanPercent = generalTotal > 0 ? (loaned / generalTotal) * 100 : 0;
  const availablePercent = Math.max(0, 100 - loanPercent);
  const gainsValue = Number(gains?.utilidad_neta || 0);
  const estimate = gainsValue + interestLeft;
  const interestRows = liveLoans.map((loan) => `<div class="interest-row"><span>${h(participantName(loan.participante_id))}</span><strong>${money(loanInterestBalance(loan))}</strong></div>`).join("");
  return `${!cycle ? `<section class="empty-season"><img src="./icon.svg" alt="" /><h2>${state.cycles.length ? "La siguiente caja se abrirá sola" : "Tu caja se abrirá sola"}</h2><p>Conéctate y registra la primera aportación o préstamo cuando empiece la temporada. Aparecerá automáticamente en tu historial.</p></section>` : ""}
    <section class="balance-card" aria-label="Saldo y distribución del dinero">
      <p class="balance-eyebrow">Saldo actual</p><p class="balance-value">${state.liquidity ? money(available) : "—"}</p>
      <p class="balance-caption">Es el dinero que hay en la caja ahora mismo.</p>
      <div class="balance-track" role="img" aria-label="${availablePercent.toFixed(0)} por ciento disponible y ${loanPercent.toFixed(0)} por ciento prestado"><span class="balance-in" style="width:${availablePercent}%"></span><span class="balance-loaned" style="width:${loanPercent}%"></span></div>
      <div class="balance-legend"><span><i class="legend-dot legend-mint"></i>En la caja ${availablePercent.toFixed(0)}%</span><span><i class="legend-dot legend-gold"></i>Prestado ${loanPercent.toFixed(0)}%</span></div>
      ${state.liquidity ? `<p class="balance-date">Actualizado ${dateText(state.liquidity.fecha)}</p>` : `<p class="balance-date">Se actualizará al cargar la caja.</p>`}
    </section>
    <div class="finance-grid mt-4">
      <article class="finance-card"><p>Dinero total general</p><strong>${money(generalTotal)}</strong><span>Lo que hay en la caja más lo que está prestado.</span></article>
      <article class="finance-card loan-finance-card"><p>En préstamo</p><strong>${money(loaned)}</strong><span>${loanPercent.toFixed(0)}% del total · ${liveLoans.length} préstamo${liveLoans.length === 1 ? "" : "s"}</span><details class="interest-details"><summary>Ver detalle de réditos</summary><p class="interest-total">${money(interestLeft)} por cobrar</p><span>Rédito simple: 5% cada 15 días completos sobre el capital pendiente; los pagos a capital reducen los periodos siguientes.</span>${interestRows || `<p class="mt-2 text-sm text-slate-500">No hay réditos por cobrar.</p>`}</details></article>
      <article class="finance-card"><p>Ganancias</p><strong class="finance-green">${money(gainsValue)}</strong><span>Intereses y multas, menos gastos.</span></article>
      <article class="finance-card estimate-card"><p>Estimado</p><strong>${money(estimate)}</strong><span>Ganancias actuales más ${money(interestLeft)} de réditos por cobrar al 5%.</span></article>
    </div>
    <section class="movements-callout mt-4"><div><h2>¿Quieres revisar un registro?</h2><p>Consulta los movimientos por fecha o por mes.</p></div><button class="btn-primary" data-action="navigate" data-view="movimientos">Ver movimientos</button></section>`;
}

function renderAlerts() {
  const cycle = selectedCycle();
  const today = todayMx();
  const dues = collectablePeople(cycle);
  const cards = dues.map((due) => {
    const lateDays = due.loans.reduce((max, loan) => Math.max(max, Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${loan.fecha_vencimiento}T00:00:00Z`)) / 86400000)), 0);
    const loanStatus = due.loanTotal > 0.01 ? (lateDays > 0 ? `${lateDays} día${lateDays === 1 ? "" : "s"} de retraso` : due.loans.some((loan) => loan.fecha_vencimiento === today) ? "Vence hoy" : "Préstamo por pagar") : "";
    const badge = due.type === "Caja y réditos" ? "badge-both" : due.type === "Caja de ahorro" ? "badge-green" : "badge-amber";
    const contributionLate = due.savingsPending && due.daysLate > 0
      ? `${due.overdueCount} corte${due.overdueCount === 1 ? "" : "s"} pendiente${due.overdueCount === 1 ? "" : "s"} · ${due.daysLate} día${due.daysLate === 1 ? "" : "s"} de retraso`
      : "";
    return `<article class="due-card"><div class="flex flex-wrap items-start justify-between gap-3"><div class="min-w-0"><h3 class="text-lg font-extrabold">${h(due.person.nombre)}</h3><span class="badge ${badge} mt-2">${due.type}</span><span class="badge badge-gray ml-2 mt-2">${frequencyLabel(due.person)}</span></div>${lateDays > 0 && due.loanTotal > 0.01 || contributionLate ? `<span class="badge badge-red">${contributionLate || "Atrasado"}</span>` : ""}</div><div class="due-detail mt-4">${due.savingsPending ? `<p><strong>Aportación pendiente:</strong> ${contributionLate ? `${contributionLate}; corte ${dateText(due.week.end)}` : `corresponde al corte ${dateText(due.week.end)}`}.</p>` : ""}${due.loanTotal > 0.01 ? `<p><strong>Préstamos por cobrar:</strong> ${money(due.loanTotal)}${loanStatus ? ` · ${loanStatus}` : ""}</p><p><strong>Réditos pendientes:</strong> ${money(due.interest)}</p>` : ""}</div><div class="mt-4 flex flex-wrap gap-2"><button class="btn-secondary" data-action="remind-whatsapp" data-person="${h(due.person.id)}">${icon("message", 17)} Recordar por WhatsApp</button><button class="btn-primary" data-action="collect-person" data-person="${h(due.person.id)}">${due.savingsPending && due.loanTotal <= 0.01 ? "Anotar ahorro" : "Cobrar"}</button></div></article>`;
  }).join("");
  const blocked = state.pending.filter((item) => item.status === "blocked");
  return `<div class="space-y-4"><section class="section-intro"><p>Solo aparecen aportaciones que corresponden al periodo actual y aún no se han registrado, además de los préstamos pendientes.</p>${cycle ? `<span>La frecuencia de cada socio define el periodo vigente.</span>` : ""}</section>${cards || `<section class="empty-season"><h2>Todo al día</h2><p>No hay recordatorios ni préstamos por cobrar.</p></section>`}${blocked.length ? `<section class="attention-card"><div class="flex items-start justify-between gap-3"><div><h2 class="font-extrabold">Movimientos rechazados</h2><p class="mt-1 text-sm">${blocked.length} movimiento${blocked.length === 1 ? "" : "s"} necesita${blocked.length === 1 ? "" : "n"} revisión. Abre cada aviso para corregirlo o descartarlo; los demás siguen sincronizándose.</p></div><span class="badge badge-red">${blocked.length}</span></div><div class="mt-4 space-y-3">${blocked.map(renderQueueEntry).join("")}</div></section>` : ""}${state.pending.some((item) => item.status === "pending") ? `<section class="card"><div class="flex items-center justify-between gap-3"><div><h2 class="font-extrabold">Guardados en este teléfono</h2><p class="mt-1 text-sm text-slate-500">Se enviarán con el mismo folio al recuperar la conexión.</p></div><button data-action="sync" class="btn-secondary" ${!isOnline() || state.syncing ? "disabled" : ""}>Enviar ahora</button></div>${state.pending.filter((item) => item.status === "pending").map(renderQueueEntry).join("")}</section>` : ""}</div>`;
}

function participantOptions(filter = "all", selected = "", onlyActive = false) {
  return activePeople().filter((person) => (!onlyActive || person.estatus === "activo") && (filter === "all" || person.tipo === filter)).map((person) => `<option value="${h(person.id)}" ${person.id === selected ? "selected" : ""}>${h(person.nombre)}${person.tipo === "externo" ? " · No participa en caja" : " · Socio"}${person.estatus === "cartera_vencida" ? " · con pagos pendientes" : ""}</option>`).join("");
}

function openLoans(cycleId = selectedCycle()?.id) {
  return state.loans.filter((loan) => loan.ciclo_id === cycleId && loan.estado === "activo" && loanBalance(loan) > 0.01);
}

function renderMovementForm() {
  const cycle = selectedCycle();
  if (!state.showMovementForm) return renderStatement(cycle);
  const choices = ["ahorro_semanal", "abono_prestamo", "pago_multa", "retiro_caja", "gasto", "ajuste_ingreso", "ajuste_egreso"];
  const loanChoices = openLoans().map((loan) => `<option value="${h(loan.id)}" data-person="${h(loan.participante_id)}">${h(participantName(loan.participante_id))} · pendiente ${money(loanBalance(loan))}</option>`).join("");
  return `
    <div class="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
      <section class="card">
        <p class="text-xs font-bold uppercase tracking-wide text-teal-700">Guardar movimiento</p><h2 class="mt-1 text-xl font-extrabold">Anotar ahorro o movimiento</h2><p class="mt-2 text-sm leading-6 text-slate-500">Si no tienes internet, el movimiento se guarda en este dispositivo y se manda después con el mismo folio.</p>
        <form id="movement-form" class="mt-6 grid gap-4 sm:grid-cols-2">
          <label class="field-label sm:col-span-2">¿Qué quieres anotar?<select class="field" name="kind" id="movement-kind" required>${choices.map((kind) => `<option value="${kind}">${movementLabels[kind]}</option>`).join("")}</select></label>
        <label class="field-label sm:col-span-2" id="movement-person-wrap">Persona<select class="field" name="participant_id" id="movement-person"><option value="">Elige a un socio</option>${participantOptions("socio", state.selectedPersonId || "")}</select></label>
          <label class="field-label hidden sm:col-span-2" id="movement-loan-wrap">Préstamo<select class="field" name="loan_id" id="movement-loan"><option value="">Elige un préstamo</option>${loanChoices}</select></label>
          <label class="field-label">Monto<input class="field" name="amount" inputmode="decimal" type="number" min="0.01" max="${MAX_DB_AMOUNT}" step="0.01" required placeholder="0.00" /></label>
          <label class="field-label">Forma de pago<select class="field" name="method" required><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option></select></label>
          <label class="field-label"><span id="movement-date-label">Fecha (sábado)</span><input class="field" id="movement-date" name="date" type="date" max="${todayMx()}" value="${lastSaturdayOnOrBefore()}" required /></label>
          <label class="field-label">Nota (opcional)<input class="field" name="note" maxlength="1000" placeholder="Un detalle breve" /></label>
          <div class="sm:col-span-2"><p id="movement-hint" class="text-xs leading-5 text-slate-500">${cycle ? `Caja: ${h(cycle.nombre)}. El registro debe quedar en un sábado abierto.` : "Prepara una caja y agrega un contacto antes de anotar movimientos."}</p><button class="btn-primary mt-4 w-full sm:w-auto" type="submit" ${!cycle || !activePeople().length || state.syncing ? "disabled" : ""}>Guardar movimiento</button><button class="btn-quiet mt-4 sm:ml-2" type="button" data-action="show-statement">Volver al estado de cuenta</button></div>
        </form>
      </section>
      <aside class="space-y-5">
        <section class="card"><h3 class="font-extrabold">Pendientes guardados</h3><p class="mt-1 text-sm text-slate-500">Se envían en orden de fecha. Si uno falla, verás el motivo y podrás corregirlo o descartarlo; los demás también se intentarán enviar.</p>${state.pending.length ? `<div class="mt-4 space-y-3">${state.pending.map(renderQueueEntry).join("")}</div>` : `<p class="mt-4 text-sm text-slate-400">No hay pendientes guardados.</p>`}</section>
        <section class="rounded-2xl border border-blue-100 bg-blue-50 p-5"><h3 class="font-extrabold text-blue-900">Un folio por movimiento</h3><p class="mt-2 text-sm leading-6 text-blue-800">Si la señal falla al enviar, volveremos a intentar el mismo folio y los mismos datos para que no se duplique.</p></section>
      </aside>
    </div>
    <section class="card mt-5"><div class="mb-4"><h2 class="text-lg font-extrabold">Historial de movimientos</h2><p class="text-sm text-slate-500">Anula un registro incorrecto con una explicación.</p></div>${renderTransactionsTable(state.transactions.filter((tx) => tx.ciclo_id === cycle?.id), true)}</section>`;
}

function renderStatement(cycle) {
  const allRows = state.transactions.filter((tx) => tx.ciclo_id === cycle?.id && (!state.statementPersonId || tx.participante_id === state.statementPersonId));
  const month = state.selectedStatementMonth;
  const rows = month ? allRows.filter((tx) => String(tx.fecha_operacion).startsWith(month)) : allRows;
  const savings = sumMoney(rows.filter((tx) => tx.tipo_movimiento === "ahorro_semanal" && !tx.anulado), (tx) => tx.monto);
  const loansGiven = sumMoney(rows.filter((tx) => tx.tipo_movimiento === "desembolso_prestamo" && !tx.anulado), (tx) => tx.monto);
  const payments = sumMoney(rows.filter((tx) => tx.tipo_movimiento === "abono_prestamo" && !tx.anulado), (tx) => tx.monto);
  const months = [...new Set(allRows.map((tx) => String(tx.fecha_operacion).slice(0, 7)))].sort().reverse();
  return `<div class="space-y-5"><section class="card"><div class="flex flex-wrap items-start justify-between gap-3"><div><h2 class="text-lg font-extrabold">Estado de cuenta</h2><p class="mt-1 text-sm text-slate-500">${state.statementPersonId ? `Movimientos de ${h(participantName(state.statementPersonId))}.` : "Movimientos más recientes primero."}</p></div><div class="flex flex-wrap gap-2">${state.statementPersonId ? '<button class="btn-secondary" data-action="clear-person-statement">Ver todos</button>' : ""}${state.isDemo ? "" : '<button class="btn-primary" data-action="new-movement">Anotar movimiento</button>'}</div></div><div class="mt-4 grid gap-3 sm:grid-cols-3"><div class="rounded-xl bg-teal-50 p-3"><p class="text-sm text-slate-600">Ahorros recibidos</p><p class="mt-1 text-lg font-extrabold">${money(savings)}</p></div><div class="rounded-xl bg-blue-50 p-3"><p class="text-sm text-slate-600">Préstamos entregados</p><p class="mt-1 text-lg font-extrabold">${money(loansGiven)}</p></div><div class="rounded-xl bg-slate-50 p-3"><p class="text-sm text-slate-600">Abonos cobrados</p><p class="mt-1 text-lg font-extrabold">${money(payments)}</p></div></div><div class="mt-4 flex flex-wrap items-end gap-3"><label class="field-label min-w-[180px]">Consultar por mes<select id="statement-month" class="field"><option value="">Todos los meses</option>${months.map((value) => `<option value="${value}" ${value === month ? "selected" : ""}>${new Intl.DateTimeFormat("es-MX", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${value}-01T12:00:00Z`))}</option>`).join("")}</select></label><p class="pb-3 text-sm text-slate-500">${month ? `Total registrado: <strong class="text-ink">${money(sumMoney(rows, (tx) => tx.monto))}</strong>` : `${rows.length} movimiento${rows.length === 1 ? "" : "s"}`}</p></div></section><section class="card">${renderTransactionsTable(rows, true)}</section>${state.pending.length ? `<section class="card"><div class="flex items-center justify-between gap-3"><div><h2 class="font-extrabold">Pendientes guardados</h2><p class="mt-1 text-sm text-slate-500">Si uno se rechaza, los demás se sincronizan por separado.</p></div><button class="btn-secondary" data-action="sync" ${!isOnline() || state.syncing ? "disabled" : ""}>Sincronizar</button></div><div class="mt-4 space-y-3">${state.pending.map(renderQueueEntry).join("")}</div></section>` : ""}<section class="card"><h3 class="font-extrabold">Historial de temporadas</h3><p class="mt-2 text-sm text-slate-600">Consulta las cajas anteriores desde tu menú.</p><button class="btn-secondary mt-3" data-action="navigate" data-view="temporadas">Ver historial de cajas</button></section></div>`;
}

function calendarWeeks(cycle) {
  if (!cycle) return [];
  const latest = todayMx() < cycle.fecha_fin ? todayMx() : cycle.fecha_fin;
  const firstSaturday = isSaturday(cycle.fecha_inicio) ? cycle.fecha_inicio : nextSaturday(cycle.fecha_inicio);
  const weeks = [];
  for (let saturday = firstSaturday, index = 1; saturday <= latest; saturday = addDays(saturday, 7), index += 1) {
    const start = saturday === cycle.fecha_inicio ? cycle.fecha_inicio : addDays(saturday, -6);
    const rows = state.transactions.filter((tx) => tx.ciclo_id === cycle.id && !tx.anulado && tx.fecha_operacion >= start && tx.fecha_operacion <= saturday);
    const savings = rows.filter((tx) => tx.tipo_movimiento === "ahorro_semanal");
    const loanPayments = rows.filter((tx) => tx.tipo_movimiento === "abono_prestamo");
    weeks.push({
      cycle, index, saturday, start, rows,
      savingsTotal: sumMoney(savings, (tx) => tx.monto),
      loanTotal: sumMoney(loanPayments, (tx) => tx.monto),
      interestTotal: sumMoney(loanPayments, (tx) => tx.interes_aplicado)
    });
  }
  return weeks;
}

function renderCalendarWeekDetail(week) {
  if (!week) return `<section class="empty-season"><h2>Elige una semana</h2><p>Toca un bloque del calendario para ver quién aportó y cuánto entró.</p></section>`;
  const grouped = new Map();
  for (const tx of week.rows) {
    if (!tx.participante_id) continue;
    const row = grouped.get(tx.participante_id) || { name: participantName(tx.participante_id), total: 0, savings: 0, loan: 0 };
    row.total = addMoney(row.total, tx.monto || 0);
    if (tx.tipo_movimiento === "ahorro_semanal") row.savings = addMoney(row.savings, tx.monto || 0);
    if (tx.tipo_movimiento === "abono_prestamo") row.loan = addMoney(row.loan, tx.monto || 0);
    grouped.set(tx.participante_id, row);
  }
  const rows = [...grouped.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name, "es"));
  const registerButtons = rows.filter(([id]) => state.people.some((person) => person.id === id)).map(([id, row]) => {
    const person = state.people.find((item) => item.id === id);
    return `<div class="movement-row"><div class="min-w-0"><p class="truncate font-bold">${h(row.name)}</p><p class="mt-1 text-xs text-slate-500">Caja ${money(row.savings)} · Préstamo ${money(row.loan)}</p></div><div class="flex shrink-0 items-center gap-2"><strong>${money(row.total)}</strong>${week.cycle.activo ? `<button class="btn-quiet" data-action="calendar-collect" data-person="${h(person.id)}" data-saturday="${week.saturday}">Anotar</button>` : ""}</div></div>`;
  }).join("");
  const canRegister = week.cycle.activo && week.saturday <= todayMx();
  const totalIn = addMoney(week.savingsTotal, week.loanTotal);
  return `<section class="card"><div class="flex flex-wrap items-start justify-between gap-3"><div><p class="eyebrow">Semana #${week.index}</p><h2 class="mt-1 text-lg font-extrabold">${dateText(week.start)} – ${dateText(week.saturday)}</h2><p class="mt-1 text-sm text-slate-500">${h(cycleName(week.cycle))}</p></div>${canRegister ? `<button class="btn-primary" data-action="calendar-collect" data-saturday="${week.saturday}">${icon("plus", 17)} Registrar pago</button>` : `<span class="badge badge-gray">Solo consulta</span>`}</div><div class="calendar-totals mt-4"><div><span>Entró por ahorro</span><strong>${money(week.savingsTotal)}</strong></div><div><span>Entró por préstamos</span><strong>${money(week.loanTotal)}</strong></div><div><span>Réditos cobrados</span><strong>${money(week.interestTotal)}</strong></div><div><span>Total recibido</span><strong>${money(totalIn)}</strong></div></div>${canRegister ? `<div class="calendar-quick-register mt-4"><label class="field-label">Registrar pago de<select class="field" id="calendar-quick-person"><option value="">Elige a una persona</option>${participantOptions("all", "", true)}</select></label><button class="btn-secondary mt-2 w-full" data-action="calendar-collect" data-saturday="${week.saturday}">Abrir registro para este sábado</button></div>` : ""}<h3 class="mt-5 font-extrabold">Personas que pagaron</h3><div class="mt-3 space-y-2">${registerButtons || emptyState("Todavía no hay pagos en esta semana.")}</div><p class="mt-3 text-xs text-slate-500">El total recibido suma ahorros y abonos anotados. Toca “Anotar” para registrar otro pago con la fecha de este sábado.</p></section>`;
}

function renderGlobalCalendar() {
  const cycle = state.cycles.find((item) => item.id === state.calendarCycleId) || selectedCycle() || state.cycles[0] || null;
  if (!cycle) return `<section class="empty-season"><h2>Aún no hay cajas</h2><p>El calendario aparecerá cuando la caja se abra con el primer movimiento.</p></section>`;
  const weeks = calendarWeeks(cycle);
  const months = [...new Set(weeks.map((week) => week.saturday.slice(0, 7)))].sort();
  const visibleWeeks = weeks.filter((week) => !state.calendarMonth || week.saturday.startsWith(state.calendarMonth));
  const groups = new Map();
  for (const week of visibleWeeks) groups.set(week.saturday.slice(0, 7), [...(groups.get(week.saturday.slice(0, 7)) || []), week]);
  let selected = weeks.find((week) => week.saturday === state.calendarWeek) || null;
  const jumpNumber = Number(String(window.location.hash.match(/#S(\d+)/i)?.[1] || ""));
  if (!selected && jumpNumber > 0) selected = weeks.find((week) => week.index === jumpNumber) || null;
  if (!selected && state.calendarWeek) selected = weeks.find((week) => week.index === Number(String(state.calendarWeek).replace(/\D/g, ""))) || null;
  const cycleChoices = [...state.cycles].sort((a, b) => String(b.fecha_inicio).localeCompare(String(a.fecha_inicio)));
  return `<div class="space-y-4"><section class="card"><div class="flex flex-wrap items-end justify-between gap-3"><div><p class="eyebrow">Ahorros y pagos por semana</p><h2 class="mt-1 text-xl font-extrabold">Calendario de la caja</h2><p class="mt-1 text-sm text-slate-500">El bloque corresponde al sábado que cierra cada semana.</p></div><form id="calendar-jump-form" class="calendar-jump"><label class="field-label">Ir a semana<input class="field" name="week" inputmode="numeric" placeholder="#S12" aria-label="Número de semana, por ejemplo S12" /></label><button class="btn-secondary mt-1" type="submit">Ir</button></form></div><div class="mt-4 grid gap-3 sm:grid-cols-2"><label class="field-label">Caja<select id="calendar-cycle" class="field">${cycleChoices.map((item) => `<option value="${h(item.id)}" ${item.id === cycle.id ? "selected" : ""}>${h(item.nombre || cycleName(item))}</option>`).join("")}</select></label><label class="field-label">Filtrar por mes<select id="calendar-month" class="field"><option value="">Todos los meses</option>${months.map((month) => `<option value="${month}" ${state.calendarMonth === month ? "selected" : ""}>${new Intl.DateTimeFormat("es-MX", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`))}</option>`).join("")}</select></label></div><div class="calendar-legend mt-4"><span><i class="legend-dot legend-mint"></i>Ahorro recibido</span><span><i class="legend-dot legend-gold"></i>Abono de préstamo</span><span><i class="legend-dot legend-empty"></i>Sin movimientos</span></div><div class="month-heatmap mt-4">${[...groups.entries()].reverse().map(([month, items]) => `<section class="month-card"><h3>${new Intl.DateTimeFormat("es-MX", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`))}</h3><div class="week-heatmap">${items.map((week) => `<button class="week-cell ${week.savingsTotal > 0 ? "week-savings" : ""} ${week.loanTotal > 0 ? "week-loan" : ""} ${selected?.saturday === week.saturday ? "week-selected" : ""}" data-action="calendar-week" data-cycle="${h(cycle.id)}" data-saturday="${week.saturday}" aria-label="Semana ${week.index}, sábado ${dateText(week.saturday)}, ahorro ${money(week.savingsTotal)}, préstamos ${money(week.loanTotal)}"><span>#S${week.index}</span><small>${new Date(`${week.saturday}T12:00:00Z`).getUTCDate()}</small></button>`).join("")}</div></section>`).join("") || emptyState("No hay semanas para mostrar en esta temporada.")}</div></section>${renderCalendarWeekDetail(selected)}</div>`;
}

function renderTransactionsTable(rows, allowCancel = false) {
  if (!rows.length) return emptyState("No hay movimientos en esta caja.");
  const sorted = [...rows].sort((a, b) => String(b.fecha_operacion).localeCompare(String(a.fecha_operacion)) || String(b.creado_at).localeCompare(String(a.creado_at)));
  return `<div class="table-wrap"><table class="table"><thead><tr><th>Fecha</th><th>Movimiento</th><th>Persona</th><th>Forma de pago</th><th>Monto</th>${allowCancel ? "<th></th>" : ""}</tr></thead><tbody>${sorted.map((tx) => {
    const hasLaterPayment = tx.tipo_movimiento === "abono_prestamo" && state.transactions.some((other) =>
      other.id !== tx.id && other.prestamo_id === tx.prestamo_id && other.tipo_movimiento === "abono_prestamo"
      && (String(other.fecha_operacion).localeCompare(String(tx.fecha_operacion)) > 0
        || (String(other.fecha_operacion) === String(tx.fecha_operacion) && String(other.creado_at).localeCompare(String(tx.creado_at)) > 0)
        || (String(other.fecha_operacion) === String(tx.fecha_operacion) && String(other.creado_at) === String(tx.creado_at) && String(other.id).localeCompare(String(tx.id)) > 0))
    );
    return `<tr><td>${dateText(tx.fecha_operacion)}</td><td>${h(movementLabels[tx.tipo_movimiento] || tx.tipo_movimiento)}${tx.anulado ? ` <span class="badge badge-red">Anulado</span>` : ""}</td><td>${h(participantName(tx.participante_id))}</td><td>${h(paymentLabels[tx.metodo_pago] || tx.metodo_pago)}</td><td class="font-bold">${money(tx.monto)}</td>${allowCancel ? `<td>${!tx.anulado ? hasLaterPayment ? `<span class="text-xs text-slate-500" title="Los abonos se corrigen del más reciente al más antiguo para no cambiar el cálculo de réditos guardado.">No se puede anular: hay pagos posteriores</span>` : `<button class="btn-quiet text-rose-700" data-action="cancel-tx" data-id="${h(tx.id)}">Anular</button>` : ""}</td>` : ""}</tr>`;
  }).join("")}</tbody></table></div>`;
}

function requestTextDialog({ title, label, placeholder = "", submitLabel = "Continuar", initialValue = "", inputMode = "text", multiline = false, maxLength = 200 }) {
  if (typeof HTMLDialogElement === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "mi-caja-native-dialog";
    const control = multiline
      ? `<textarea class="field" name="value" maxlength="${maxLength}" rows="4" placeholder="${h(placeholder)}" required>${h(initialValue)}</textarea>`
      : `<input class="field" name="value" type="text" inputmode="${h(inputMode)}" maxlength="${maxLength}" value="${h(initialValue)}" placeholder="${h(placeholder)}" required />`;
    dialog.innerHTML = `<form class="mi-caja-dialog-form"><h2>${h(title)}</h2><label class="field-label">${h(label)}${control}</label><div class="flex justify-end gap-2"><button class="btn-secondary" type="button" data-cancel>Cancelar</button><button class="btn-primary" type="submit">${h(submitLabel)}</button></div></form>`;
    const finish = (value) => { dialog.removeEventListener("close", onClose); dialog.close(); dialog.remove(); resolve(value); };
    const onClose = () => { dialog.remove(); resolve(null); };
    dialog.addEventListener("close", onClose, { once: true });
    dialog.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const value = String(new FormData(event.currentTarget).get("value") || "").trim();
      if (value) finish(value);
    });
    dialog.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); dialog.close(); });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector("[name=value]")?.focus();
  });
}

async function whatsappLink(person, message = null) {
  let phone = state.contactPhones[person.id] || "";
  if (!phone) {
    const entered = await requestTextDialog({ title: "Agregar teléfono", label: `WhatsApp de ${person.nombre}`, placeholder: "Ejemplo: 5215512345678", inputMode: "tel", submitLabel: "Abrir WhatsApp", maxLength: 20 });
    if (!entered) return;
    phone = entered.replace(/\D/g, "");
    if (phone.length < 10 || phone.length > 15) { toast("Escribe un número con lada de país, por ejemplo 5215512345678.", "error"); return; }
    const saved = await saveContactPhone(person.id, phone);
    toast(saved ? "Teléfono guardado en este dispositivo." : "No se pudo guardar el teléfono en este dispositivo.", saved ? "success" : "error");
  }
  const body = message || `Hola, ${person.nombre}.`;
  const url = `https://wa.me/${phone}?text=${encodeURIComponent(body)}`;
  // Browsers return null for noopener windows even when the tab opens. Never
  // use that return value to navigate away from the current app.
  window.open(url, "_blank", "noopener,noreferrer");
}

function dueReminderMessage(person) {
  const due = participantDues(person);
  const parts = [];
  if (due.savingsPending) parts.push(`Tu aportación ${frequencyLabel(person).toLowerCase()} corresponde al periodo ${dateText(due.week.start)}–${dateText(due.week.end)}.`);
  if (due.loanTotal > 0.01) parts.push(`Tienes ${money(due.loanTotal)} pendiente de tus préstamos${due.interest > 0.01 ? `, incluidos ${money(due.interest)} de intereses` : ""}.`);
  return `Hola, ${person.nombre} 😊\n\nTe recordamos con gusto: ${parts.join(" ")}\n\nCuando puedas, ¿nos apoyas con este pendiente? Si ya lo atendiste, puedes ignorar este mensaje. ¡Gracias! 🙌`;
}

function whatsappTemplates(person) {
  const transactions = state.transactions.filter((tx) => tx.participante_id === person.id && !tx.anulado);
  const savings = sumMoney(transactions.filter((tx) => tx.tipo_movimiento === "ahorro_semanal"), (tx) => tx.monto);
  const activeLoans = state.loans.filter((loan) => loan.participante_id === person.id && loan.estado === "activo");
  const debt = sumMoney(activeLoans, (loan) => loanBalance(loan));
  return [
    { title: "Saludo", text: `Hola, ${person.nombre} 😊\n\nEspero que estés muy bien. Te mando un saludo y quedo al pendiente. ¡Que tengas un excelente día!` },
    { title: "Aviso general", text: `Hola, ${person.nombre} 😊\n\nTe escribo para compartirte un aviso de la caja. Cuando tengas oportunidad, por favor comunícate conmigo. ¡Gracias!` },
    { title: "Estado de cuenta", text: `Hola, ${person.nombre} 😊\n\nTe comparto un resumen de tus movimientos registrados:\nAportaciones a la caja: ${money(savings)}\nPréstamos pendientes: ${money(debt)}\n\nSi ves algún dato que debamos revisar, avísame y lo comprobamos.` }
  ];
}

function renderWhatsappTemplateModal() {
  const person = state.people.find((row) => row.id === state.whatsappPersonId);
  if (!person) return "";
  const templates = whatsappTemplates(person);
  return `<div class="modal-backdrop whatsapp-backdrop" data-whatsapp-backdrop><section class="whatsapp-modal" role="dialog" aria-modal="true" aria-labelledby="whatsapp-title"><div class="flex items-start justify-between gap-3"><div><p class="eyebrow">Mensaje para ${h(person.nombre)}</p><h2 id="whatsapp-title" class="text-xl font-extrabold">Elige un mensaje</h2></div><button class="icon-button" data-action="close-whatsapp" aria-label="Cerrar">${icon("close", 19)}</button></div><p class="mt-2 text-sm text-slate-500">Se abrirá WhatsApp con el texto listo para revisar y enviar.</p><div class="mt-4 space-y-2">${templates.map((item, index) => `<button class="whatsapp-template" data-action="whatsapp-template" data-person="${h(person.id)}" data-template="${index}"><strong>${h(item.title)}</strong><span>${h(item.text.split("\n")[0])}</span></button>`).join("")}</div></section></div>`;
}

function renderContactHistory(transactions, person) {
  const groups = new Map();
  for (const tx of transactions) {
    const month = String(tx.fecha_operacion || "").slice(0, 7) || "sin-fecha";
    groups.set(month, [...(groups.get(month) || []), tx]);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  if (!ordered.length) return `<p class="mt-3 text-sm text-slate-500">${h(person.nombre)} todavía no tiene movimientos.</p>`;
  return `<div class="contact-month-history mt-3">${ordered.map(([month, rows], index) => {
    const monthLabel = month === "sin-fecha" ? "Sin fecha" : new Intl.DateTimeFormat("es-MX", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`));
    return `<details class="contact-history-month" ${index === 0 ? "open" : ""}><summary><span>${h(monthLabel)}</span><span>${rows.length} movimiento${rows.length === 1 ? "" : "s"}</span></summary><div class="mt-2 space-y-2">${rows.map((tx) => `<div class="movement-row"><div><p class="font-semibold">${h(movementLabels[tx.tipo_movimiento] || tx.tipo_movimiento)}${tx.anulado ? " · Anulado" : ""}</p><p class="mt-1 text-sm text-slate-500">${dateText(tx.fecha_operacion)} · ${h(paymentLabels[tx.metodo_pago] || tx.metodo_pago)}</p></div><strong>${money(tx.monto)}</strong></div>`).join("")}</div></details>`;
  }).join("")}</div>`;
}


function renderPersonalCalendar() {
  const person = state.people.find((row) => row.id === state.calendarPersonId);
  if (!person) return `<section class="empty-season"><h2>No encontramos ese contacto</h2><button class="btn-secondary mt-4" data-action="calendar-contact-back">Volver a Contactos</button></section>`;
  const history = state.transactions
    .filter((tx) => tx.participante_id === person.id && !tx.anulado && ["ahorro_semanal", "abono_prestamo"].includes(tx.tipo_movimiento) && tx.fecha_operacion)
    .sort((a, b) => String(b.fecha_operacion).localeCompare(String(a.fecha_operacion)) || String(b.creado_at).localeCompare(String(a.creado_at)));
  const byDate = new Map();
  history.forEach((tx) => byDate.set(tx.fecha_operacion, [...(byDate.get(tx.fecha_operacion) || []), tx]));
  const currentMonth = todayMx().slice(0, 7);
  const firstMonth = history.length ? history[history.length - 1].fecha_operacion.slice(0, 7) : currentMonth;
  const months = [];
  for (let cursor = new Date(`${firstMonth}-01T12:00:00Z`); cursor.toISOString().slice(0, 7) <= currentMonth; cursor.setUTCMonth(cursor.getUTCMonth() + 1)) {
    months.push(cursor.toISOString().slice(0, 7));
  }
  const calendars = months.reverse().map((month) => {
    const [year, monthNumber] = month.split("-").map(Number);
    const offset = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
    const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const cells = Array.from({ length: offset }, () => '<span class="contact-calendar-day blank" aria-hidden="true"></span>');
    for (let day = 1; day <= days; day += 1) {
      const date = `${month}-${String(day).padStart(2, "0")}`;
      const transactions = byDate.get(date) || [];
      const savings = sumMoney(transactions.filter((tx) => tx.tipo_movimiento === "ahorro_semanal"), (tx) => tx.monto);
      const loanPayment = sumMoney(transactions.filter((tx) => tx.tipo_movimiento === "abono_prestamo"), (tx) => tx.monto);
      const tone = savings && loanPayment ? "mixed" : savings ? "savings" : loanPayment ? "loan" : "";
      const title = transactions.length ? `${dateText(date)} · Caja ${money(savings)} · Préstamos ${money(loanPayment)}` : dateText(date);
      cells.push(`<span class="contact-calendar-day ${tone}" title="${h(title)}"><strong>${day}</strong>${transactions.length ? `<small>${money(savings + loanPayment)}</small>` : ""}</span>`);
    }
    const label = new Intl.DateTimeFormat("es-MX", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`));
    return `<article class="contact-calendar-month"><h3>${h(label)}</h3><div class="contact-calendar-grid">${["D", "L", "M", "M", "J", "V", "S"].map((day) => `<span class="contact-calendar-weekday">${day}</span>`).join("")}${cells.join("")}</div></article>`;
  }).join("");
  const totals = history.reduce((result, tx) => {
    if (tx.tipo_movimiento === "ahorro_semanal") result.savings = addMoney(result.savings, tx.monto || 0);
    else result.loans = addMoney(result.loans, tx.monto || 0);
    return result;
  }, { savings: 0, loans: 0 });
  return `<div class="space-y-4"><section class="card"><button class="btn-quiet" data-action="calendar-contact-back">${icon("arrow", 17)} Volver a Contactos</button><div class="mt-3"><p class="eyebrow">Aportaciones y pagos</p><h2 class="text-2xl font-extrabold">${h(person.nombre)}</h2><p class="mt-1 text-sm text-slate-500">Fechas registradas durante toda la historia de esta caja y sus temporadas anteriores.</p></div><div class="calendar-legend mt-4"><span><i class="legend-dot legend-mint"></i>Aportación a la caja</span><span><i class="legend-dot legend-gold"></i>Pago de préstamo</span></div><div class="calendar-totals mt-4"><div><span>Aportaciones</span><strong>${money(totals.savings)}</strong></div><div><span>Pagos de préstamos</span><strong>${money(totals.loans)}</strong></div></div></section>${history.length ? `<section class="contact-calendar-list">${calendars}</section>` : `<section class="empty-season"><h2>Sin fechas registradas</h2><p>Cuando se anote una aportación o un pago de préstamo, aparecerá aquí.</p></section>`}${history.length ? `<section class="card"><h3 class="font-extrabold">Movimientos marcados</h3><div class="mt-3 space-y-2">${history.map((tx) => `<div class="movement-row"><div><p class="font-semibold">${h(movementLabels[tx.tipo_movimiento] || tx.tipo_movimiento)}</p><p class="mt-1 text-sm text-slate-500">${dateText(tx.fecha_operacion)} · ${h(cycleName(state.cycles.find((cycle) => cycle.id === tx.ciclo_id)))}</p></div><strong>${money(tx.monto)}</strong></div>`).join("")}</div></section>` : ""}</div>`;
}

function renderPeople() {
  const cycleId = selectedCycle()?.id;
  const query = state.personSearch.toLocaleLowerCase("es").trim();
  const digits = query.replace(/\D/g, "");
  const people = state.people.filter((person) => person.nombre.toLocaleLowerCase("es").includes(query) || (digits && String(state.contactPhones[person.id] || "").includes(digits)))
    .filter((person) => state.personFilter !== "with-movements" || state.transactions.some((tx) => tx.participante_id === person.id));
  const personRows = people.map((person) => {
    const due = participantDues(person, selectedCycle());
    const loans = state.loans.filter((loan) => loan.participante_id === person.id && loan.ciclo_id === cycleId && loan.estado === "activo");
    const balance = due.loanTotal;
    const transactions = state.transactions.filter((tx) => tx.participante_id === person.id).sort((a, b) => String(b.fecha_operacion).localeCompare(String(a.fecha_operacion)) || String(b.creado_at).localeCompare(String(a.creado_at)));
    const selected = state.selectedPersonId === person.id;
    const phone = state.contactPhones[person.id];
    const dueBadge = due.type ? `<span class="badge ${due.type === "Caja y réditos" ? "badge-both" : due.type === "Caja de ahorro" ? "badge-green" : "badge-amber"}">${due.type}</span>` : "";
    const frequencyControl = person.tipo === "socio" ? `<div class="frequency-row mt-4"><div><span>Tipo de nómina</span><strong>${frequencyLabel(person)}</strong></div><button class="icon-button frequency-edit" data-action="edit-frequency" data-person="${h(person.id)}" aria-label="Editar tipo de nómina">${icon("edit", 17)}</button></div>${state.frequencyEditorPersonId === person.id ? `<label class="field-label mt-3">Tipo de nómina<select id="contact-frequency" class="field" data-person="${h(person.id)}" ${state.frequencySavingId === person.id ? "disabled" : ""} required><option value="semanal" ${person.frecuencia_aportacion !== "quincenal" ? "selected" : ""}>Semanal</option><option value="quincenal" ${person.frecuencia_aportacion === "quincenal" ? "selected" : ""}>Quincenal</option></select></label>` : ""}` : "";

    return `<article class="contact-card ${person.tipo === "externo" ? "external" : ""} ${selected ? "expanded" : ""}"><button class="contact-heading" data-action="toggle-person" data-id="${h(person.id)}" aria-expanded="${selected}"><span class="min-w-0"><strong class="block truncate text-base">${h(person.nombre)}</strong><span class="mt-2 flex flex-wrap items-center gap-2">${person.tipo === "externo" ? '<span class="badge badge-amber">No participa en caja</span>' : '<span class="badge badge-green">Socio</span>'}${dueBadge}</span><span class="mt-2 block truncate text-sm text-slate-500">${h(phone || "Sin teléfono")}</span></span><span class="shrink-0 text-right">${balance > 0.01 ? `<strong class="block text-lg">${money(balance)}</strong><span class="text-sm text-slate-500">por cobrar</span>` : `<span class="badge badge-gray">Al corriente</span>`}</span></button>${selected ? `<div class="contact-details"><div class="flex flex-wrap gap-2">${person.tipo === "socio" || loans.length ? `<button class="btn-primary" data-action="collect-person" data-person="${h(person.id)}">${person.tipo === "socio" ? "Registrar ingreso o pago" : "Registrar pago"}</button>` : `<button class="btn-primary" data-action="loan-person" data-person="${h(person.id)}">Prestar dinero</button>`}<button class="btn-secondary" data-action="whatsapp" data-person="${h(person.id)}">${icon("message",16)} WhatsApp</button>${person.tipo === "socio" ? `<button class="btn-secondary" data-action="open-contact-calendar" data-person="${h(person.id)}">${icon("calendar", 16)} Ver calendario</button>` : ""}</div>${frequencyControl}<h3 class="mt-5 font-extrabold">Movimientos de ${h(person.nombre)}</h3><p class="mt-1 text-xs text-slate-500">Agrupados por mes, del más reciente al más antiguo.</p>${renderContactHistory(transactions, person)}</div>` : ""}</article>`;
  }).join("");
  const withMovementsCount = state.people.filter((person) => state.transactions.some((tx) => tx.participante_id === person.id)).length;
  return `<div class="space-y-4"><section class="card"><p class="text-sm text-slate-600">Toca una persona para consultar sus movimientos, su calendario y sus pagos pendientes.</p>${state.showPersonForm ? `<form id="person-form" class="person-form mt-5"><label class="field-label">Nombre completo<input class="field" name="name" maxlength="200" required placeholder="Nombre de la persona" /></label><label class="field-label">Teléfono de WhatsApp<input class="field" name="phone" type="tel" inputmode="tel" maxlength="20" required placeholder="Con lada de país" /></label><label class="field-label">Tipo de nómina<select class="field" name="frequency" required><option value="semanal" selected>Semanal</option><option value="quincenal">Quincenal</option></select></label><p class="text-sm text-slate-500">Al agregarlo, participa en la caja. El teléfono se guarda solo en este teléfono.</p><div class="flex gap-2"><button class="btn-primary" type="submit" ${!isOnline() && !state.isDemo || state.syncing ? "disabled" : ""}>Guardar socio</button><button class="btn-secondary" type="button" data-action="toggle-person-form">Cancelar</button></div></form>` : ""}</section><section class="card"><div class="flex flex-wrap items-end justify-between gap-3"><form id="search-person-form" class="search-form"><label class="search-box">${icon("search", 19)}<input name="query" type="search" value="${h(state.personSearch)}" placeholder="Buscar socio o teléfono" aria-label="Buscar contacto" /></label></form><button class="btn-secondary" data-action="general-movements">Movimientos generales</button></div><div class="mt-4 flex flex-wrap gap-2"><button class="filter-chip ${state.personFilter === "all" ? "active" : ""}" data-action="person-filter" data-filter="all">Todos (${state.people.length})</button><button class="filter-chip ${state.personFilter === "with-movements" ? "active" : ""}" data-action="person-filter" data-filter="with-movements">Con movimientos (${withMovementsCount})</button></div><div class="mt-4 space-y-3">${personRows || emptyState("No encontramos contactos con ese nombre.")}</div></section></div>`;
}
function renderLoans() {
  const cycle = selectedCycle();
  const hasLoanPending = state.pending.some((item) => item.action === "loan" && item.payload.p_ciclo_id === cycle?.id);
  const loans = state.loans.filter((loan) => loan.ciclo_id === cycle?.id).sort((a, b) => String(b.fecha_desembolso).localeCompare(String(a.fecha_desembolso)));
  const open = loans.filter((loan) => loanBalance(loan) > 0.01);
  const rows = open.map((loan) => { const person = state.people.find((row) => row.id === loan.participante_id); const due = participantDues(person, cycle); return `<article class="loan-card ${person?.tipo === "externo" ? "external" : ""}"><div class="flex flex-wrap items-start justify-between gap-3"><div><h3 class="text-lg font-extrabold">${h(participantName(loan.participante_id))}</h3><div class="mt-2 flex flex-wrap gap-2">${person?.tipo === "externo" ? '<span class="badge badge-amber">No participa en caja</span>' : '<span class="badge badge-green">Socio</span>'}<span class="badge badge-gray">5% cada 15 días</span></div><p class="mt-2 text-sm text-slate-500">Entregado ${dateText(loan.fecha_desembolso)}</p></div><span class="badge badge-amber">Por cobrar</span></div><div class="loan-numbers mt-4"><div><span>Capital inicial</span><strong>${money(loan.capital_original)}</strong></div><div><span>Réditos actuales</span><strong>${money(loanInterestBalance(loan))}</strong></div><div><span>Falta por pagar</span><strong>${money(loanBalance(loan))}</strong></div></div><div class="mt-4 flex flex-wrap gap-2"><button class="btn-primary" data-action="collect-person" data-person="${h(loan.participante_id)}" data-loan="${h(loan.id)}">Registrar pago</button>${due.loanTotal > 0.01 ? `<button class="btn-secondary" data-action="whatsapp" data-person="${h(loan.participante_id)}">${icon("message", 17)} Recordar</button>` : ""}</div></article>`; }).join("");
  const newContact = state.loanPersonChoice === "__new__";
  return `<div class="grid gap-5">
    ${state.showLoanForm ? `<section class="card"><p class="text-xs font-bold uppercase tracking-wide text-teal-700">Nuevo préstamo</p><h2 class="mt-1 text-xl font-extrabold">Prestar dinero</h2><p class="mt-2 text-sm leading-6 text-slate-500">Se calcula 5% cada 15 días completos sobre el capital que siga pendiente. Los pagos a capital reducen los réditos siguientes. No hace falta definir un plazo fijo.</p>
      ${!cycle ? `<p class="info-banner mt-4">La temporada se abrirá al confirmar la primera operación. Necesitas conexión para crear un préstamo.</p>` : ""}
      <form id="loan-form" class="mt-5 space-y-4">
        <fieldset class="loan-recipient-picker"><legend class="field-label">¿A quién se lo prestas?</legend><div class="loan-recipient-list">${activePeople().map((person) => `<label class="loan-recipient-option"><input type="radio" name="person_choice" value="${h(person.id)}" ${state.loanPersonChoice === person.id ? "checked" : ""} required /><span class="loan-recipient-avatar">${h(person.nombre.slice(0, 1).toUpperCase())}</span><span class="loan-recipient-copy"><strong>${h(person.nombre)}</strong><small>${person.tipo === "externo" ? "No participa en caja" : "Socio"}</small></span></label>`).join("")}<label class="loan-recipient-option loan-recipient-new"><input type="radio" name="person_choice" value="__new__" ${newContact ? "checked" : ""} required /><span class="loan-recipient-avatar">+</span><span class="loan-recipient-copy"><strong>Agregar contacto externo</strong><small>No participa en caja</small></span></label></div></fieldset>
        <div id="loan-new-contact" class="space-y-4 ${newContact ? "" : "hidden"}"><p class="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Se agregará con la etiqueta “No participa en caja”.</p><label class="field-label">Nombre<input class="field" name="new_name" maxlength="200" ${newContact ? "required" : ""} placeholder="Nombre del contacto" /></label><label class="field-label">Teléfono de WhatsApp<input class="field" name="new_phone" type="tel" inputmode="tel" maxlength="20" placeholder="Con lada de país" /></label></div>
        <label class="field-label">Cantidad a prestar${moneyField("capital", null, { required: true, placeholder: "0.00", extra: `maxlength="16" aria-label="Cantidad a prestar en pesos"` })}</label>
        <label class="field-label">Fecha de entrega<input class="field" name="date" type="date" value="${todayMx()}" min="${cycle?.fecha_inicio || ""}" max="${todayMx()}" required /><span class="field-hint">La fecha se llena con hoy. Para guardar un préstamo, selecciona un sábado.</span></label>
        <label class="field-label">Forma de entrega<select class="field" name="method"><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option></select></label>
        <button class="btn-primary w-full" type="submit" ${(!isOnline() && !state.isDemo) || state.syncing || hasLoanPending ? "disabled" : ""}>Confirmar préstamo</button>
        ${hasLoanPending ? `<p class="rounded-xl bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">Hay un préstamo pendiente de confirmar. Espera a que sincronice o revisa el folio guardado antes de intentar otro.</p>` : ""}
      </form>
    </section>` : ""}
    <section class="card"><div class="mb-4"><h2 class="text-lg font-extrabold">Ver préstamos activos</h2><p class="text-sm text-slate-600">Consulta el saldo pendiente y registra los pagos.</p></div>${rows ? `<div class="space-y-3">${rows}</div>` : emptyState("No hay préstamos por cobrar.")}${loans.some((loan) => loanBalance(loan) <= 0.01) ? `<details class="mt-5"><summary class="cursor-pointer text-sm font-bold text-slate-600">Préstamos pagados (${loans.filter((loan) => loanBalance(loan) <= 0.01).length})</summary><div class="mt-3 space-y-2">${loans.filter((loan) => loanBalance(loan) <= 0.01).map((loan) => `<p class="rounded-xl bg-slate-50 p-3 text-sm">${h(participantName(loan.participante_id))} · ${dateText(loan.fecha_desembolso)} · ${money(loan.capital_original + loan.interes_total)}</p>`).join("")}</div></details>` : ""}</section>
  </div>`;
}

function renderCollectionForm() {
  const person = state.people.find((row) => row.id === state.collectionPersonId);
  const cycle = selectedCycle();
  if (!person) return `<section class="empty-season"><h2>No encontramos ese contacto</h2><p>Vuelve a Pendientes o Contactos y selecciona a la persona otra vez.</p><button class="btn-secondary mt-4" data-action="collection-back">Volver</button></section>`;
  const due = participantDues(person, cycle);
  const loans = due.loans;
  const selectedLoan = loans.find((loan) => loan.id === state.selectedLoanForPayment) || loans[0] || null;
  const operationDate = state.collectionDate || todayMx();
  const interest = selectedLoan ? loanInterestBalance(selectedLoan, operationDate) : 0;
  const lastPaymentDate = selectedLoan ? lastLoanPaymentDate(selectedLoan) : "";
  const backdatedLoanDate = Boolean(lastPaymentDate && operationDate < lastPaymentDate);
  const saturdayOnlyHelp = loans.length && (!isSaturday(operationDate) || backdatedLoanDate) ? `<p class="info-banner mt-4">${!isSaturday(operationDate) ? "La aportación de caja puede registrarse hoy. Para un abono de préstamo elige un sábado en el calendario." : `Ese préstamo ya tiene un abono posterior (${dateText(lastPaymentDate)}). Para conservar el cálculo quincenal, registra el abono después de esa fecha.`}</p>` : "";
  const operationDateCaption = operationDate === todayMx() ? `fecha de hoy (${dateText(operationDate)})` : `sábado seleccionado (${dateText(operationDate)})`;
  return `<div class="space-y-4"><section class="collection-person"><button class="btn-quiet" data-action="collection-back">${icon("arrow", 18)} Volver</button><h2 class="mt-3 text-2xl font-extrabold">${h(person.nombre)}</h2><p class="mt-1 text-sm text-slate-600">Anota lo que entregó. Cada movimiento guardará su propio folio.</p>${person.tipo === "externo" ? '<span class="badge badge-amber mt-3">No participa en caja</span>' : '<span class="badge badge-green mt-3">Socio de la caja</span>'}${!cycle ? `<p class="info-banner mt-4">La temporada se abrirá al guardar el primer movimiento. Para abrirla, necesitas conexión a internet.</p>` : `<p class="mt-2 text-xs text-slate-500">${h(cycle.nombre)} · se registrará con la ${operationDateCaption}.</p>`}</section>
    <form id="collection-form" class="card space-y-5">
      ${person.tipo === "socio" ? `<section class="payment-section"><div class="flex items-center justify-between gap-3"><div><h3 class="font-extrabold">Ahorro para la caja</h3><p class="mt-1 text-sm text-slate-600">${due.savingsPending ? "Tiene un recordatorio pendiente." : "Cantidad que aportó."}</p></div><span class="badge badge-green">Caja de ahorro</span></div><label class="field-label mt-4">¿Cuánto aportó?${moneyField("savings", null, { placeholder: "0.00", extra: `maxlength="16" aria-label="Cantidad de ahorro en pesos"` })}</label></section>` : ""}
      ${loans.length ? `<section class="payment-section"><div class="flex flex-wrap items-start justify-between gap-3"><div><h3 class="font-extrabold">Abono de préstamo</h3><p class="mt-1 text-sm text-slate-600">Se calcula 5% cada 15 días completos sobre el capital pendiente. El pago se aplica primero a réditos y luego a capital.</p></div><span class="badge badge-amber">${loans.length} préstamo${loans.length === 1 ? "" : "s"}</span></div><label class="field-label mt-4">Préstamo<select class="field" name="loan_id" id="collection-loan" required>${loans.map((loan) => `<option value="${h(loan.id)}" ${loan.id === selectedLoan?.id ? "selected" : ""}>Saldo total ${money(loanBalance(loan, operationDate))}</option>`).join("")}</select></label><div class="loan-summary-grid mt-3"><div><span>Réditos pendientes</span><strong>${money(interest)}</strong></div><div><span>Deuda total</span><strong>${money(selectedLoan ? loanBalance(selectedLoan, operationDate) : 0)}</strong></div></div><fieldset class="mt-4"><legend class="field-label">¿Cómo quieres aplicar el pago?</legend><div class="segmented-options mt-2"><label><input type="radio" name="loan_mode" value="interest-only" ${interest > 0 ? "checked" : "disabled"} /><span>Solo réditos</span></label><label><input type="radio" name="loan_mode" value="with-capital" ${interest <= 0 ? "checked" : ""} /><span>Abonar a capital</span></label></div></fieldset><label class="field-label mt-4">Cantidad recibida${moneyField("loan_amount", "collection-loan-amount", { placeholder: "0.00", extra: `maxlength="16" aria-label="Cantidad recibida en pesos" ${!isSaturday(operationDate) || backdatedLoanDate ? "disabled" : ""}` })}</label><div class="interest-preview mt-3"><span>Se aplica a réditos</span><strong id="collection-interest">${money(0)}</strong><span>Se aplica a capital</span><strong id="collection-capital-applied">${money(0)}</strong></div><div class="payment-total"><span>Total recibido</span><strong id="collection-total">${money(0)}</strong></div>${saturdayOnlyHelp}</section>` : ""}
      <label class="field-label">Forma de entrega<select class="field" name="method"><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option></select></label>
      <div class="flex flex-wrap gap-2"><button class="btn-primary" type="submit" ${(!cycle && !isOnline()) || state.syncing ? "disabled" : ""}>Guardar ingreso o pago</button><button class="btn-secondary" type="button" data-action="collection-back">Cancelar</button></div>
    </form></div>`;
}

function updateCollectionPreview() {
  const form = document.querySelector("#collection-form");
  if (!form) return;
  const data = new FormData(form);
  const loan = state.loans.find((row) => row.id === String(data.get("loan_id") || ""));
  const payment = moneyInputValue(data.get("loan_amount"));
  const mode = String(data.get("loan_mode") || "interest-only");
  const operationDate = state.collectionDate || todayMx();
  const interestDue = loan ? loanInterestBalance(loan, operationDate) : 0;
  const total = Number.isFinite(payment) && payment > 0 ? Math.min(payment, loan ? (mode === "interest-only" ? interestDue : loanBalance(loan, operationDate)) : 0) : 0;
  const interest = Math.min(total, interestDue);
  const capital = Math.max(0, total - interest);
  const interestLabel = document.querySelector("#collection-interest");
  const capitalLabel = document.querySelector("#collection-capital-applied");
  const totalLabel = document.querySelector("#collection-total");
  if (interestLabel) interestLabel.textContent = money(interest);
  if (capitalLabel) capitalLabel.textContent = money(capital);
  if (totalLabel) totalLabel.textContent = money(total);
}

async function saveCollection(form) {
  const data = new FormData(form);
  const person = state.people.find((row) => row.id === state.collectionPersonId);
  let cycle = selectedCycle();
  const date = state.collectionDate || todayMx();
  const method = String(data.get("method") || "");
  const savings = moneyInputValue(data.get("savings"));
  const loanId = String(data.get("loan_id") || "");
  const loan = state.loans.find((row) => cycle?.activo && row.id === loanId && row.ciclo_id === cycle.id && row.participante_id === person?.id && row.estado === "activo");
  const loanPayment = moneyInputValue(data.get("loan_amount"));
  const interest = loan ? loanInterestBalance(loan, date) : 0;
  if (!person) { toast("El contacto ya no está disponible. Actualiza la información e intenta otra vez.", "error"); return; }
  if (!Number.isFinite(savings) || savings < 0 || savings > MAX_DB_AMOUNT) { toast("Revisa la cantidad del ahorro; puede quedar en blanco o ser mayor que cero con hasta dos decimales.", "error"); return; }
  if (savings > 0 && (person.tipo !== "socio" || person.estatus !== "activo")) { toast("Solo un socio activo puede aportar ahorro a la caja.", "error"); return; }
  if (loanPayment > 0 && !loan) { toast("Elige uno de los préstamos activos de esta persona.", "error"); return; }
  if (loanPayment > 0 && (!Number.isFinite(loanPayment) || loanPayment > loanBalance(loan, date))) { toast("El pago debe ser mayor que cero y no superar el saldo pendiente del préstamo.", "error"); return; }
  if (loanPayment > 0 && !isSaturday(date)) { toast("El ahorro se puede anotar cualquier día. Los abonos de préstamo se registran en sábado; abre el calendario y elige uno.", "error"); return; }
  if (loanPayment > 0 && date < lastLoanPaymentDate(loan)) { toast(`Ese préstamo ya tiene un abono posterior (${dateText(lastLoanPaymentDate(loan))}). Elige una fecha posterior para conservar el orden de los réditos.`, "error"); return; }
  if (savings <= 0 && loanPayment <= 0) { toast("Escribe la cantidad del ahorro recibido o el pago del préstamo.", "error"); return; }
  if (!loan && savings <= 0) { toast("Escribe la cantidad del ahorro recibido.", "error"); return; }
  if (!["efectivo", "transferencia"].includes(method)) { toast("Elige efectivo o transferencia como forma de entrega.", "error"); return; }
  const paymentMode = String(data.get("loan_mode") || "interest-only");
  if (loanPayment > 0 && paymentMode === "interest-only" && loanPayment > interest) { toast(`Elige “Abonar a capital” para un pago mayor que los réditos (${money(interest)}).`, "error"); return; }
  if ((!cycle || !cycle.activo) && !state.isDemo && !isOnline()) { toast("La primera caja se abre con conexión. Conéctate una vez para guardar el primer ingreso; después podrás usar la cola sin señal.", "error"); return; }
  const interestPaid = Math.min(loanPayment, interest);
  const capitalPaid = Math.max(0, loanPayment - interestPaid);
  const summary = [savings > 0 ? `Ahorro: ${money(savings)}` : "", loanPayment > 0 ? `Abono: ${money(loanPayment)} (réditos ${money(interestPaid)} y capital ${money(capitalPaid)})` : ""].filter(Boolean).join("\n");
  if (!window.confirm(`Confirma el registro para ${person.nombre}:\n\n${summary}\nFecha automática: ${dateText(date)} · ${paymentLabels[method]}\n\n${state.isDemo ? "Solo cambiarán los datos de prueba." : isOnline() ? "Se enviará ahora." : "Se guardará en este teléfono y se enviará al recuperar conexión."}`)) return;
  if (!cycle?.activo && !state.isDemo) {
    if (!isOnline()) { toast("La primera caja se abre con conexión. Conéctate una vez para guardar el primer ingreso; después podrás usar la cola sin señal.", "error"); return; }
    const { error } = await supabase.rpc("asegurar_caja_automatica");
    if (error) { toast(friendlyError(error), "error"); return; }
    await refreshData();
    cycle = selectedCycle();
  }
  if (!cycle?.activo) { toast("No hay una caja abierta para esta fecha. La temporada se abrirá automáticamente cuando corresponda.", "error"); return; }
  const dateValidation = person.tipo === "socio" && savings > 0 ? validateIncomeDate(date, cycle) : validateSaturdayAndCycle(date, cycle, "La fecha del abono");
  if (dateValidation) { toast(friendlyError({ message: dateValidation }), "error"); return; }
  const items = [];
  const common = { p_ciclo_id: cycle.id, p_metodo_pago: method, p_fecha_operacion: date, p_participante_id: person.id, p_nota: null };
  let queueTime = Date.parse(nextQueuedAt());
  if (savings > 0) {
    const payload = { ...common, p_monto: Number(savings.toFixed(2)), p_id: crypto.randomUUID() };
    items.push({ id: payload.p_id, action: "income", owner_id: state.user.id, payload, created_at: new Date(queueTime++).toISOString(), status: "pending", last_error: null });
  }
  if (loan && loanPayment > 0) {
    const payload = { ...common, p_tipo_movimiento: "abono_prestamo", p_monto: Number(loanPayment.toFixed(2)), p_prestamo_id: loan.id, p_id: crypto.randomUUID() };
    items.push({ id: payload.p_id, action: "movement", owner_id: state.user.id, payload, created_at: new Date(queueTime++).toISOString(), status: "pending", last_error: null });
  }
  if (state.isDemo) recordDemoCollection(items, person);
  else {
    await storeQueueRecords(items);
    await refreshPending();
    if (isOnline()) await syncQueue();
    else toast("El registro quedó guardado en este teléfono y se enviará cuando vuelva la conexión.", "success");
  }
  state.view = state.collectionReturnView || "alertas";
  state.collectionPersonId = null;
  state.selectedLoanForPayment = null;
  state.collectionDate = null;
  renderShell();
}

function renderSeasonManagement() {
  const activeCycle = state.cycles.find((row) => row.activo) || null;
  const selected = activeCycle || state.cycles.find((row) => row.id === state.selectedCycleId) || state.cycles[0] || null;
  const closure = selected ? state.closures.find((row) => row.ciclo_id === selected.id) : null;
  const gain = selected ? state.gains.find((row) => row.ciclo_id === selected.id) : null;
  const pendingForCycle = activeCycle ? state.pending.filter((item) => item.payload.p_ciclo_id === activeCycle.id) : [];
  const unpaidLoans = activeCycle ? openLoans(activeCycle.id) : [];
  const savingsTotal = activeCycle ? sumMoney(state.transactions.filter((tx) => tx.ciclo_id === activeCycle.id && tx.tipo_movimiento === "ahorro_semanal" && !tx.anulado), (tx) => tx.monto) : 0;
  const finalDayReached = activeCycle && activeCycle.fecha_fin <= todayMx();
  const sortedCycles = [...state.cycles].sort((a, b) => String(b.fecha_inicio).localeCompare(String(a.fecha_inicio)));
  const historyRows = sortedCycles.map((row) => {
    const rowClosure = state.closures.find((item) => item.ciclo_id === row.id);
    const rowGain = Number(rowClosure?.utilidad_neta ?? state.gains.find((item) => item.ciclo_id === row.id)?.utilidad_neta ?? 0);
    return `<article class="history-card"><div class="flex flex-wrap items-start justify-between gap-3"><div><h3 class="font-extrabold">${h(row.nombre || "Caja")}</h3><p class="mt-1 text-sm text-slate-500">${dateText(row.fecha_inicio)} – ${dateText(row.fecha_fin)}</p></div><span class="badge ${row.activo ? "badge-green" : "badge-gray"}">${row.activo ? "Abierta" : "Entregada"}</span></div><div class="mt-3 flex items-end justify-between gap-3"><div><p class="text-sm text-slate-500">Ganancias</p><strong class="text-lg">${money(rowGain)}</strong></div>${rowClosure ? `<span class="badge badge-green">Reparto guardado</span>` : ""}</div></article>`;
  }).join("");
  const finalForm = !activeCycle ? "" : finalDayReached ? `<section class="final-count-card"><div><span class="badge badge-amber">Una vez al entregar</span><h3 class="mt-3 text-xl font-extrabold">Cuenta el dinero final</h3><p class="mt-1 text-sm leading-6 text-slate-600">Al entregar la caja, registra una sola vez el efectivo y el saldo del banco. Se compararán con los registros; si la diferencia pasa de $10, explica por qué.</p></div>${state.expectedBalances ? `<div class="expected-grid mt-4"><div><span>Efectivo esperado</span><strong>${money(state.expectedBalances.efectivo)}</strong></div><div><span>Banco esperado</span><strong>${money(state.expectedBalances.transferencias)}</strong></div></div>` : `<p class="info-banner mt-4">Conéctate para calcular los saldos antes de entregar.</p>`}<form id="final-reconcile-form" class="mt-4 grid gap-4 sm:grid-cols-2"><label class="field-label">Efectivo contado<input class="field" name="cash" type="number" min="0" max="${MAX_DB_AMOUNT}" step="0.01" inputmode="decimal" required /></label><label class="field-label">Saldo real del banco<input class="field" name="bank" type="number" min="0" max="${MAX_DB_AMOUNT}" step="0.01" inputmode="decimal" required /></label><label class="field-label sm:col-span-2">Explicación si la diferencia pasa de $10<input class="field" name="note" maxlength="1000" placeholder="Escribe una explicación breve" /></label><div class="sm:col-span-2"><button class="btn-primary w-full sm:w-auto" type="submit" ${!isOnline() || !state.expectedBalances || state.syncing || state.actionBusy || pendingForCycle.length || unpaidLoans.length || savingsTotal <= 0 ? "disabled" : ""}>Entregar y guardar en historial</button></div></form>${unpaidLoans.length ? `<p class="info-banner mt-4">Quedan ${unpaidLoans.length} préstamo${unpaidLoans.length === 1 ? "" : "s"} por cobrar. Registra esos pagos antes de entregar la caja.</p><button class="btn-secondary mt-3" data-action="navigate" data-view="prestamos">Ver préstamos por cobrar</button>` : ""}${pendingForCycle.length ? `<p class="info-banner mt-4">Hay ${pendingForCycle.length} movimiento${pendingForCycle.length === 1 ? "" : "s"} sin enviar. Sincronízalos antes de entregar.</p>` : ""}${savingsTotal <= 0 ? `<p class="info-banner mt-4">Aún no hay ahorros para calcular el reparto.</p>` : ""}</section>` : `<div class="info-banner mt-4">La entrega estará disponible el ${dateText(activeCycle.fecha_fin)}. Hasta entonces puedes seguir anotando entradas y pagos.</div>`;
  const current = activeCycle ? `<section class="season-card"><div class="flex flex-wrap items-start justify-between gap-3"><div><p class="eyebrow">Temporada en curso</p><h2 class="mt-1 text-xl font-extrabold">${h(activeCycle.nombre)}</h2><p class="mt-1 text-sm text-slate-600">${dateText(activeCycle.fecha_inicio)} – ${dateText(activeCycle.fecha_fin)}</p></div><span class="badge badge-green">Abierta</span></div><div class="season-stats mt-4"><div><span>Ahorros anotados</span><strong>${money(savingsTotal)}</strong></div><div><span>Préstamos por cobrar</span><strong>${unpaidLoans.length}</strong></div><div><span>Ganancias hasta hoy</span><strong>${money(gain?.utilidad_neta || 0)}</strong></div></div>${finalForm}</section>` : selected && closure ? `<section class="season-card"><p class="eyebrow">Caja entregada</p><h2 class="mt-1 text-xl font-extrabold">${h(selected.nombre)}</h2><p class="mt-2 text-slate-600">Ganancias repartidas: <strong>${money(closure.utilidad_neta)}</strong></p><p class="mt-1 text-sm text-slate-500">El resultado y la parte de cada socio se guardaron en el historial.</p>${state.shares.filter((share) => share.cierre_id === closure.id).length ? `<details class="mt-4"><summary class="cursor-pointer font-bold text-forest-700">Ver reparto por socio</summary><div class="mt-3 space-y-2">${state.shares.filter((share) => share.cierre_id === closure.id).map((share) => `<div class="movement-row"><span>${h(participantName(share.participante_id))} · ${Number(share.porcentaje).toFixed(2)}%</span><strong>${money(share.monto_utilidad)}</strong></div>`).join("")}</div></details>` : ""}</section>` : !activeCycle ? `<section class="empty-season"><h2>Tu primera temporada se abrirá sola</h2><p>Al guardar la primera aportación o préstamo, aparecerá aquí en tu historial.</p></section>` : "";
  return `<div class="space-y-4">${current}<section class="card"><div class="flex flex-wrap items-end justify-between gap-3"><div><h2 class="text-lg font-extrabold">Historial de cajas</h2><p class="mt-1 text-sm text-slate-600">${state.cycles.length} caja${state.cycles.length === 1 ? "" : "s"} en total, con sus ganancias y estado.</p></div></div>${historyRows ? `<div class="history-list mt-4">${historyRows}</div>` : `<div class="empty mt-4">Las cajas que cierres aparecerán aquí. La primera se crea automáticamente con la actividad.</div>`}</section></div>`;
}

function renderView() {
  if (state.loading && !state.cycles.length && !state.people.length) return `<div class="card py-12 text-center text-slate-500">Cargando la información de tu caja…</div>`;
  switch (state.view) {
    case "movimientos": return renderMovementForm();
    case "calendario": return renderGlobalCalendar();
    case "calendario-contacto": return renderPersonalCalendar();
    case "alertas": return renderAlerts();
    case "personas": return renderPeople();
    case "prestamos": return renderLoans();
    case "cobrar": return renderCollectionForm();
    case "temporadas": return renderSeasonManagement();
    default: return renderDashboard();
  }
}

async function fetchAll(table, select = "*", orderColumn = "id") {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let query = supabase.from(table).select(select);
    if (orderColumn) query = query.order(orderColumn, { ascending: true });
    const { data, error } = await query.range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) return rows;
  }
}

async function loadCachedData(userId = state.user?.id) {
  if (!userId) return;
  const [cycles, people, loans, transactions, arqueos, gains, closures, shares, flow] = await Promise.all([
    cacheRead("cycles", userId), cacheRead("people", userId), cacheRead("loans", userId), cacheRead("transactions", userId),
    cacheRead("arqueos", userId), cacheRead("gains", userId), cacheRead("closures", userId), cacheRead("shares", userId), cacheRead("flow", userId)
  ]);
  if (state.user?.id !== userId) return;
  if (cycles) state.cycles = cycles;
  if (people) state.people = people;
  if (loans) state.loans = loans;
  if (transactions) state.transactions = transactions;
  if (arqueos) state.arqueos = arqueos;
  if (gains) state.gains = gains;
  if (closures) state.closures = closures;
  if (shares) state.shares = shares;
  if (flow) state.flow = flow;
  if (!state.selectedCycleId && state.cycles.length) state.selectedCycleId = state.cycles.find((cycle) => cycle.activo)?.id || state.cycles[0].id;
}

async function refreshData() {
  const userId = state.user?.id;
  if (!userId || state.isDemo || !isOnline()) return;
  if (refreshPromise) {
    if (refreshPromiseOwner === userId) return refreshPromise;
    await refreshPromise;
    if (state.user?.id !== userId) return;
    return refreshData();
  }
  refreshPromiseOwner = userId;
  let request;
  request = (async () => {
    state.loading = true;
    renderShell();
    try {
      const [cycles, people, loans, transactions, arqueos, gains, closures, shares] = await Promise.all([
        fetchAll("ciclos"), fetchAll("socios_y_clientes"), fetchAll("prestamos"), fetchAll("transacciones"),
        fetchAll("arqueos_semanales"), fetchAll("v_ganancias", "*", "ciclo_id"), fetchAll("cierres_ciclo"), fetchAll("reparto_utilidades")
      ]);
      if (state.user?.id !== userId) return;
      state.cycles = cycles.sort((a,b) => String(b.fecha_inicio).localeCompare(String(a.fecha_inicio)));
      state.people = people.sort((a,b) => a.nombre.localeCompare(b.nombre, "es"));
      state.loans = loans;
      state.transactions = transactions.sort((a,b) => String(b.fecha_operacion).localeCompare(String(a.fecha_operacion)));
      state.arqueos = arqueos.sort((a,b) => String(b.fecha_sabado).localeCompare(String(a.fecha_sabado)));
      state.gains = gains;
      state.closures = closures;
      state.shares = shares;
      if (!state.selectedCycleId || !state.cycles.some((cycle) => cycle.id === state.selectedCycleId)) {
        state.selectedCycleId = state.cycles.find((cycle) => cycle.activo)?.id || state.cycles[0]?.id || null;
      }
      const cycle = selectedCycle();
      state.liquidity = null;
      state.expectedBalances = null;
      state.flow = [];
      if (cycle) {
        const { data: liquidity, error: liquidityError } = await supabase.rpc("liquidez_actual", { p_ciclo_id: cycle.id });
        if (state.user?.id !== userId) return;
        if (liquidityError) throw liquidityError;
        state.liquidity = liquidity;
        if (cycle.activo && cycle.fecha_fin <= todayMx()) {
          const [cash, bank] = await Promise.all([
            supabase.rpc("fn_efectivo_disponible", { p_ciclo_id: cycle.id, p_fecha: cycle.fecha_fin }),
            supabase.rpc("fn_saldo_transferencias", { p_ciclo_id: cycle.id, p_fecha: cycle.fecha_fin })
          ]);
          if (state.user?.id !== userId) return;
          if (cash.error || bank.error) throw cash.error || bank.error;
          state.expectedBalances = { efectivo: Number(cash.data), transferencias: Number(bank.data) };
        }
        const { data: flow, error: flowError } = await supabase.from("v_flujo_semanal").select("*").eq("ciclo_id", cycle.id).order("semana_sabado", { ascending: true });
        if (state.user?.id !== userId) return;
        if (!flowError) state.flow = flow || [];
        else toast("No pudimos cargar el resumen de movimientos por semana. Actualiza la pantalla o revisa tu conexión.", "error");
      }
      if (state.user?.id !== userId) return;
      await Promise.all([
        cacheWrite("cycles", state.cycles, userId), cacheWrite("people", state.people, userId), cacheWrite("loans", state.loans, userId),
        cacheWrite("transactions", state.transactions, userId), cacheWrite("arqueos", state.arqueos, userId), cacheWrite("gains", state.gains, userId),
        cacheWrite("closures", state.closures, userId), cacheWrite("shares", state.shares, userId), cacheWrite("flow", state.flow, userId)
      ]);
      if (state.user?.id === userId) state.refreshAt = new Date().toISOString();
    } catch (error) {
      if (state.user?.id === userId) toast(friendlyError(error), "error");
    } finally {
      if (state.user?.id === userId) { state.loading = false; renderShell(); }
      if (refreshPromise === request) { refreshPromise = null; refreshPromiseOwner = null; }
    }
  })();
  refreshPromise = request;
  return request;
}

async function startSession(session) {
  const transition = ++sessionTransition;
  state.isDemo = false;
  state.session = session || null;
  state.user = session?.user || null;
  state.accessConfirmed = false;
  state.mustChangePassword = false;
  if (state.passwordRecovery) {
    if (!session?.user) {
      setPasswordRecovery(false);
      renderLogin("El enlace de recuperación ya no es válido. Solicita uno nuevo.");
      return;
    }
    renderPasswordRecovery();
    return;
  }
  if (!session?.user) {
    state.view = "inicio"; state.menuOpen = false; state.showMovementForm = false; state.selectedPersonId = null; state.statementPersonId = null;
    resetData(); state.pending = []; state.selectedCycleId = null;
    renderLogin();
    return;
  }
  if (!isOnline()) {
    renderLogin("Conéctate a internet para confirmar tu acceso. Después podrás seguir usando la caja sin señal.", session.user.email || "");
    return;
  }
  try {
    const { data: mustChange, error } = await supabase.rpc("mi_caja_requiere_cambio_contrasena");
    if (error) throw error;
    if (transition !== sessionTransition) return;
    state.mustChangePassword = mustChange === true;
  } catch (error) {
    if (transition !== sessionTransition) return;
    state.mustChangePassword = false;
    renderLogin(isNetworkError(error)
      ? "No pudimos confirmar tu acceso porque se perdió internet. Conéctate e inicia sesión de nuevo."
      : friendlyError(error), session.user.email || "");
    return;
  }
  if (state.mustChangePassword) {
    renderPasswordChange();
    return;
  }
  state.accessConfirmed = true;
  requestPersistentStorage();
  loadLocalPreferences();
  appScreen.classList.remove("hidden");
  authScreen.classList.add("hidden");
  await loadCachedData(session.user.id);
  if (transition !== sessionTransition) return;
  await loadContactPhones(session.user.id);
  if (transition !== sessionTransition) return;
  await refreshPending();
  if (transition !== sessionTransition) return;
  renderShell();
  if (isOnline()) {
    await refreshData();
    if (transition !== sessionTransition) return;
    await syncQueue();
  }
}

async function submitLogin(form) {
  const data = new FormData(form);
  const email = String(data.get("email") || "").trim();
  const password = String(data.get("password") || "");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true; button.textContent = "Entrando…";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { renderLogin("Escribe el correo electrónico y la contraseña de tu cuenta.", email); return; }
  setPasswordRecovery(false);
  let result;
  let error;
  try { ({ data: result, error } = await supabase.auth.signInWithPassword({ email, password })); }
  catch (networkError) { renderLogin(friendlyError(networkError), email); return; }
  if (error) { renderLogin(error.message.toLowerCase().includes("invalid login credentials") ? "El correo o la contraseña no son correctos." : friendlyError(error), email); return; }
  await startSession(result.session);
}

async function submitPasswordChange(form) {
  const data = new FormData(form);
  const current = String(data.get("current") || "");
  const password = String(data.get("password") || "");
  const confirm = String(data.get("confirm") || "");
  if (!current) { renderPasswordChange("Escribe tu contraseña temporal actual para confirmar tu identidad."); return; }
  if (password.length < 10) { renderPasswordChange("La contraseña debe tener al menos 10 caracteres."); return; }
  if (password === current) { renderPasswordChange("La contraseña nueva debe ser distinta de la temporal actual."); return; }
  if (password !== confirm) { renderPasswordChange("Las contraseñas no coinciden."); return; }
  const button = form.querySelector("button[type=submit]");
  button.disabled = true; button.textContent = "Guardando…";
  const verified = await verifyCurrentPassword(current);
  if (!verified) { renderPasswordChange("La contraseña actual no es correcta. Intenta de nuevo."); return; }
  const { data: result, error } = await supabase.auth.updateUser({ password });
  if (error) { renderPasswordChange(friendlyError(error)); return; }
  state.user = result.user;
  state.session = { ...state.session, user: result.user };
  state.mustChangePassword = false;
  toast("Contraseña guardada. Ya puedes usar la aplicación.", "success");
  await startSession(state.session);
}

async function verifyCurrentPassword(password) {
  if (!state.user?.email) return false;
  const { data, error } = await supabase.auth.signInWithPassword({ email: state.user.email, password });
  if (error || data.user?.id !== state.user.id) return false;
  state.session = data.session;
  state.user = data.user;
  return true;
}

async function changeProfilePassword(form) {
  const data = new FormData(form);
  const current = String(data.get("current") || "");
  const password = String(data.get("password") || "");
  const confirm = String(data.get("confirm") || "");
  if (password.length < 10) { toast("La nueva contraseña debe tener al menos 10 caracteres.", "error"); return; }
  if (current === password) { toast("Elige una contraseña diferente de la actual.", "error"); return; }
  if (password !== confirm) { toast("Las contraseñas nuevas no coinciden.", "error"); return; }
  if (!await verifyCurrentPassword(current)) { toast("La contraseña actual no es correcta. No se hizo ningún cambio.", "error"); return; }
  const { data: result, error } = await supabase.auth.updateUser({ password });
  if (error) { toast(friendlyError(error), "error"); return; }
  state.user = result.user;
  state.session = { ...state.session, user: result.user };
  state.menuOpen = false;
  toast("Contraseña actualizada.", "success");
  renderShell();
}

function validateSaturdayAndCycle(date, cycle, label = "La fecha") {
  if (!cycle) return "La caja se abrirá automáticamente con el primer movimiento. Revisa tu conexión e inténtalo de nuevo.";
  if (!date || !isSaturday(date)) return `${label} debe ser sábado.`;
  if (date > todayMx()) return `${label} no puede estar en el futuro.`;
  if (date < cycle.fecha_inicio || date > cycle.fecha_fin) return `${label} debe quedar dentro de la caja abierta.`;
  const lastArqueo = state.arqueos.filter((row) => row.ciclo_id === cycle.id).sort((a,b) => String(b.fecha_sabado).localeCompare(String(a.fecha_sabado)))[0];
  if (lastArqueo && date <= lastArqueo.fecha_sabado) return "Ese sábado ya se cerró. Elige un sábado posterior al último cierre.";
  return "";
}

function validateIncomeDate(date, cycle) {
  if (!cycle) return "La caja se abrirá automáticamente con el primer movimiento. Revisa tu conexión e inténtalo de nuevo.";
  if (!date) return "Elige la fecha de la aportación.";
  if (date > todayMx()) return "La fecha no puede estar en el futuro.";
  if (date < cycle.fecha_inicio || date > cycle.fecha_fin) return "La fecha debe quedar dentro de la caja abierta.";
  if (state.arqueos.some((row) => row.ciclo_id === cycle.id && row.fecha_sabado >= date)) return "Ese periodo ya se cerró. Elige una fecha posterior al último cierre.";
  return "";
}

function personForKind(kind) {
  const person = document.querySelector("#movement-person");
  const loan = document.querySelector("#movement-loan");
  const personWrap = document.querySelector("#movement-person-wrap");
  const loanWrap = document.querySelector("#movement-loan-wrap");
  const dateInput = document.querySelector("#movement-date");
  const dateLabel = document.querySelector("#movement-date-label");
  const needsPerson = ["ahorro_semanal", "abono_prestamo", "pago_multa"].includes(kind);
  personWrap?.classList.toggle("hidden", !needsPerson);
  loanWrap?.classList.toggle("hidden", kind !== "abono_prestamo");
  if (kind === "ahorro_semanal") {
    if (dateLabel) dateLabel.textContent = "Fecha de aportación (cualquier día)";
    if (dateInput) dateInput.value = todayMx();
  } else {
    if (dateLabel) dateLabel.textContent = "Fecha (sábado)";
    if (dateInput) dateInput.value = lastSaturdayOnOrBefore();
  }
  if (!needsPerson && person) person.value = "";
  if (kind === "ahorro_semanal" && person) person.innerHTML = `<option value="">Elige a un socio</option>${participantOptions("socio", "", true)}`;
  else if (person) person.innerHTML = `<option value="">Elige a una persona</option>${participantOptions()}`;
  if (kind === "abono_prestamo" && loan) {
    loan.innerHTML = `<option value="">Elige un préstamo</option>${openLoans().map((row) => `<option value="${h(row.id)}" data-person="${h(row.participante_id)}">${h(participantName(row.participante_id))} · pendiente ${money(loanBalance(row))}</option>`).join("")}`;
  }
}

async function saveMovement(form) {
  if (state.isDemo) { toast("El registro de movimientos generales no está disponible en el demo; usa Cobros o Préstamos. No se envió nada a Supabase.", "info"); return; }
  const data = new FormData(form);
  const cycle = selectedCycle();
  const kind = String(data.get("kind"));
  const date = String(data.get("date"));
  const amount = moneyInputValue(data.get("amount"));
  const method = String(data.get("method"));
  const note = String(data.get("note") || "").trim() || null;
  let participantId = String(data.get("participant_id") || "") || null;
  let loanId = String(data.get("loan_id") || "") || null;
  const validation = kind === "ahorro_semanal"
    ? validateIncomeDate(date, cycle)
    : validateSaturdayAndCycle(date, cycle, "La fecha del movimiento");
  if (validation) { toast(validation, "error"); return; }
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_DB_AMOUNT) { toast("Escribe un monto mayor a cero, dentro del límite permitido y con máximo dos decimales.", "error"); return; }
  if (note && note.length > 1000) { toast("La nota no puede tener más de 1,000 caracteres.", "error"); return; }
  if (kind === "abono_prestamo") {
    const loan = state.loans.find((row) => row.id === loanId);
    if (!loan) { toast("Elige un préstamo activo para registrar el abono.", "error"); return; }
    participantId = loan.participante_id;
    if (amount > loanBalance(loan) + 0.001) { toast("El abono es mayor que el saldo pendiente del préstamo.", "error"); return; }
  }
  if (["ahorro_semanal", "abono_prestamo", "pago_multa"].includes(kind) && !participantId) { toast("Elige a la persona relacionada con este movimiento.", "error"); return; }
  const person = state.people.find((row) => row.id === participantId);
  if (kind === "ahorro_semanal" && person?.tipo !== "socio") { toast("El ahorro semanal se registra para socios.", "error"); return; }
  if (["abono_prestamo"].includes(kind) && !loanId) { toast("Elige el préstamo al que corresponde el abono.", "error"); return; }
  const pId = crypto.randomUUID();
  const payload = kind === "ahorro_semanal"
    ? { p_ciclo_id: cycle.id, p_monto: Number(amount.toFixed(2)), p_metodo_pago: method, p_fecha_operacion: date, p_participante_id: participantId, p_id: pId, p_nota: note }
    : { p_ciclo_id: cycle.id, p_tipo_movimiento: kind, p_monto: Number(amount.toFixed(2)), p_metodo_pago: method, p_fecha_operacion: date, p_participante_id: participantId, p_prestamo_id: loanId, p_nota: note, p_id: pId };
  const largeNote = amount >= LARGE_AMOUNT_CONFIRMATION ? "\n\nEl monto es alto. Revisa que no tenga un cero de más." : "";
  const deliveryNote = isOnline() ? "Se enviará ahora." : "Se guardará en este teléfono y se enviará al volver internet.";
  if (!window.confirm(`Confirma el movimiento:\n\n${movementLabels[kind]}: ${money(amount)}\nPersona: ${person ? person.nombre : "No aplica"}\nFecha: ${dateText(date)}\nPago: ${paymentLabels[method]}\n\n${deliveryNote}${largeNote}`)) return;
  const action = kind === "ahorro_semanal" ? "income" : "movement";
  const record = { id: payload.p_id, action, owner_id: state.user.id, payload, created_at: nextQueuedAt(), status: "pending", last_error: null };
  try { await storePut("queue", record); } catch (error) { toast(friendlyError(error), "error"); return; }
  await refreshPending();
  if (isOnline()) {
    await syncQueue();
    if (state.pending.some((item) => item.id === payload.p_id && item.status === "pending")) toast("La conexión se interrumpió. El movimiento quedó guardado con el mismo folio para volver a intentar.", "info");
  }
  else toast("Quedó guardado en este dispositivo y se enviará cuando vuelva internet.", "success");
}

async function syncQueue() {
  if (state.syncing || !isOnline() || !state.user || state.isDemo) return;
  const ownerId = state.user.id;
  state.syncing = true;
  renderShell();
  let syncedCount = 0;
  let rejectedCount = 0;
  let firstRejected = "";
  try {
    let rows = (await storeGetAll("queue")).filter((item) => item.owner_id === ownerId).sort((a,b) => String(queuedDate(a)).localeCompare(String(queuedDate(b))) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    for (const item of rows) {
      if (state.user?.id !== ownerId) break;
      if (item.status === "blocked") continue;
      try {
        const rpcName = item.action === "loan" ? "crear_prestamo" : item.action === "income" ? "registrar_aportacion_cualquier_dia" : "registrar_transaccion";
        const { error } = await supabase.rpc(rpcName, item.payload);
        if (state.user?.id !== ownerId) break;
        if (error) throw error;
        await storeDelete("queue", item.id);
        syncedCount += 1;
      } catch (error) {
        if (state.user?.id !== ownerId) break;
        if (isNetworkError(error)) {
          await storePut("queue", { ...item, status: "pending", last_error: error.message || String(error) });
          break;
        }
        if (!isDefinitiveServerRejection(error)) {
          await storePut("queue", { ...item, status: "pending", last_error: error.message || String(error) });
          break;
        }
        await storePut("queue", { ...item, status: "blocked", last_error: error.message || String(error) });
        rejectedCount += 1;
        if (!firstRejected) firstRejected = `${queuedLabel(item)} del ${dateText(queuedDate(item))}: ${queueErrorText({ ...item, last_error: error.message || String(error) })}`;
      }
    }
  } catch (error) {
    if (state.user?.id === ownerId) toast(friendlyError(error), "error");
  } finally {
    state.syncing = false;
    if (state.user?.id === ownerId) {
      await refreshPending();
      if (syncedCount) toast(`${syncedCount} registro${syncedCount === 1 ? "" : "s"} sincronizado${syncedCount === 1 ? "" : "s"} correctamente.`, "success");
      if (rejectedCount) toast(`${rejectedCount} movimiento${rejectedCount === 1 ? "" : "s"} requiere${rejectedCount === 1 ? "" : "n"} revisión. ${firstRejected} Los otros pendientes también se intentaron enviar.`, "error");
      if (isOnline()) await refreshData();
    } else if (state.user && !state.isDemo && isOnline()) {
      queueMicrotask(() => syncQueue());
    }
  }
}

async function correctQueuedItem(form) {
  const rows = await storeGetAll("queue");
  const item = rows.find((row) => row.id === form.dataset.queueCorrection && row.owner_id === state.user?.id);
  if (!item || item.status !== "blocked") { toast("Ese pendiente ya no está disponible para corregir.", "error"); return; }
  if (/p_id ya fue usado/i.test(String(item.last_error || ""))) { toast(queueErrorText(item), "error"); return; }
  const data = new FormData(form);
  const payload = { ...item.payload };
  const cycle = state.cycles.find((row) => row.id === payload.p_ciclo_id);
  if (!cycle) { toast("No aparece la caja de este movimiento. Conéctate para actualizar la información y vuelve a intentar.", "error"); return; }
  const note = String(data.get("note") || "").trim() || null;
  if (note && note.length > 1000) { toast("La nota no puede tener más de 1,000 caracteres.", "error"); return; }
  if (item.action === "loan") {
    const participantId = String(data.get("participant_id") || "");
    const participant = state.people.find((person) => person.id === participantId);
    const capital = moneyInputValue(data.get("capital"));
    const date = String(data.get("date") || "");
    const weeks = Math.floor((Date.parse(`${cycle.fecha_fin}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / (7 * 86400000));
    const method = String(data.get("method") || "");
    const validation = validateSaturdayAndCycle(date, cycle, "La fecha de entrega");
    if (validation) { toast(validation, "error"); return; }
    if (!participant || participant.estatus !== "activo") { toast("Elige a una persona activa para este préstamo.", "error"); return; }
    if (!Number.isFinite(capital) || capital <= 0 || capital > MAX_DB_AMOUNT) { toast("El capital debe ser mayor que cero y tener máximo dos decimales.", "error"); return; }
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 52 || addDays(date, weeks * 7) > cycle.fecha_fin) { toast("El préstamo debe entregarse antes del último sábado para que haya tiempo de liquidarlo.", "error"); return; }
    if (!["efectivo", "transferencia"].includes(method)) { toast("Elige efectivo o transferencia como forma de pago.", "error"); return; }
    if (participant.tipo === "externo") {
      const outstanding = sumMoney(state.loans.filter((loan) => loan.participante_id === participant.id && loan.estado === "activo"), (loan) => loanCapitalBalance(loan));
      if (outstanding + capital > Number(participant.limite_credito || 0)) { toast(`El préstamo superaría el límite de crédito de ${money(participant.limite_credito)}.`, "error"); return; }
    }
    payload.p_participante_id = participantId;
    payload.p_capital = Number(capital.toFixed(2));
    payload.p_plazo_semanas = weeks;
    payload.p_fecha_desembolso = date;
    payload.p_metodo_pago = method;
    payload.p_nota = note;
    if (!window.confirm(`Se corregirá el préstamo de ${participant.nombre} por ${money(capital)}. Se conservará el mismo folio y se volverán a revisar las reglas de la caja. ¿Continuar?`)) return;
  } else if (item.action === "income") {
    const participantId = String(data.get("participant_id") || "");
    const participant = state.people.find((person) => person.id === participantId && person.tipo === "socio" && person.estatus === "activo");
    const amount = moneyInputValue(data.get("amount"));
    const date = String(data.get("date") || "");
    const method = String(data.get("method") || "");
    const validation = validateIncomeDate(date, cycle);
    if (validation) { toast(validation, "error"); return; }
    if (!participant) { toast("Elige un socio activo de la caja.", "error"); return; }
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_DB_AMOUNT) { toast("La cantidad debe ser mayor que cero, tener hasta dos decimales y respetar el límite permitido.", "error"); return; }
    if (!["efectivo", "transferencia"].includes(method)) { toast("Elige efectivo o transferencia como forma de entrega.", "error"); return; }
    payload.p_participante_id = participant.id;
    payload.p_monto = Number(amount.toFixed(2));
    payload.p_fecha_operacion = date;
    payload.p_metodo_pago = method;
    payload.p_nota = note;
    if (!window.confirm(`Se corregirá el ingreso a caja de ${participant.nombre} por ${money(amount)}. Se conservará el mismo folio. ¿Continuar?`)) return;
  } else {
    const kind = String(data.get("kind") || "");
    const participantId = String(data.get("participant_id") || "") || null;
    const loanId = String(data.get("loan_id") || "") || null;
    const date = String(data.get("date") || "");
    const amount = moneyInputValue(data.get("amount"));
    const method = String(data.get("method") || "");
    const validation = validateSaturdayAndCycle(date, cycle, "La fecha del movimiento");
    if (validation) { toast(validation, "error"); return; }
    if (!["ahorro_semanal", "abono_prestamo", "pago_multa", "retiro_caja", "gasto", "ajuste_ingreso", "ajuste_egreso"].includes(kind)) { toast("Elige un tipo de movimiento válido.", "error"); return; }
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_DB_AMOUNT) { toast("El monto debe ser mayor que cero, tener hasta dos decimales y respetar el límite permitido.", "error"); return; }
    if (!["efectivo", "transferencia"].includes(method)) { toast("Elige efectivo o transferencia como forma de pago.", "error"); return; }
    const needsPerson = ["ahorro_semanal", "abono_prestamo", "pago_multa"].includes(kind);
    let participant = state.people.find((person) => person.id === participantId);
    if (kind === "abono_prestamo") {
      const loan = state.loans.find((row) => row.id === loanId && row.ciclo_id === cycle.id);
      if (!loan) { toast("Elige un préstamo de esta caja para registrar el abono.", "error"); return; }
      if (amount > loanBalance(loan) + 0.001) { toast("El abono supera lo que queda por pagar en ese préstamo.", "error"); return; }
      participant = state.people.find((person) => person.id === loan.participante_id);
      payload.p_prestamo_id = loan.id;
      payload.p_participante_id = loan.participante_id;
    } else {
      if (kind !== "abono_prestamo" && loanId) { toast("Quita el préstamo relacionado porque este movimiento no es un abono.", "error"); return; }
      payload.p_prestamo_id = null;
      payload.p_participante_id = needsPerson ? participantId : null;
    }
    if (needsPerson && !participant) { toast("Elige a una persona relacionada con este movimiento.", "error"); return; }
    if (kind === "ahorro_semanal" && participant?.tipo !== "socio") { toast("El ahorro semanal solo se registra para socios.", "error"); return; }
    payload.p_tipo_movimiento = kind;
    payload.p_monto = Number(amount.toFixed(2));
    payload.p_fecha_operacion = date;
    payload.p_metodo_pago = method;
    payload.p_nota = note;
    const personName = participant?.nombre || "No aplica";
    if (!window.confirm(`Se corregirá ${movementLabels[kind]} por ${money(amount)} para ${personName}, el ${dateText(date)}. Se conservará el mismo folio (${payload.p_id}) y se volverán a revisar las reglas de la caja. ¿Continuar?`)) return;
  }
  await storePut("queue", { ...item, payload, status: "pending", last_error: null });
  await refreshPending();
  toast(isOnline() ? "Corrección guardada. Se intentará enviar ahora con el mismo folio." : "Corrección guardada en este teléfono; se enviará cuando vuelva internet.", "success");
  if (isOnline()) await syncQueue();
}

async function createPerson(form) {
  const data = new FormData(form);
  const name = String(data.get("name") || "").trim();
  const phone = String(data.get("phone") || "").replace(/\D/g, "");
  const frequency = String(data.get("frequency") || "");
  if (!state.isDemo && state.loading) { toast("Espera a que termine la actualización antes de agregar un contacto.", "info"); return; }
  if (!name) { toast("Escribe el nombre de la persona.", "error"); return; }
  if (!["semanal", "quincenal"].includes(frequency)) { toast("Elige si la aportación será semanal o quincenal.", "error"); return; }
  if (phone && (phone.length < 10 || phone.length > 15)) { toast("Revisa el teléfono e incluye la lada del país. Usa solo entre 10 y 15 dígitos.", "error"); return; }
  if (state.people.some((person) => normalizedPersonName(person.nombre) === normalizedPersonName(name))) { toast("Ya hay un contacto con ese nombre. Búscalo en la lista para evitar duplicarlo.", "error"); return; }
  if (state.isDemo) {
    const person = { id: crypto.randomUUID(), owner_id: state.user.id, nombre: name, tipo: "socio", estatus: "activo", limite_credito: 0, frecuencia_aportacion: frequency };
    state.people.push(person);
    if (phone) state.contactPhones[person.id] = phone;
    toast("Socio agregado solo a los datos de prueba.", "success"); form.reset(); state.showPersonForm = false; renderShell(); return;
  }
  if (!isOnline()) { toast("Conéctate para guardar una persona.", "error"); return; }
  let person;
  try { person = await createContactViaRpc({ name, type: "socio", limit: 0, frequency }); }
  catch (error) {
    if (isNetworkError(error)) {
      await refreshData();
      const found = state.people.find((row) => row.tipo === "socio" && normalizedPersonName(row.nombre) === normalizedPersonName(name));
      if (found) {
        await clearContactAttempt(state.user.id, name, "socio", 0, frequency);
        toast("El contacto ya aparece en la lista. No hace falta volver a guardarlo.", "info");
        return;
      }
      toast("No se confirmó el alta. Tu teléfono conservó el mismo folio; revisa la conexión y vuelve a intentar.", "error");
      return;
    }
    toast(friendlyError(error), "error");
    return;
  }
  state.people = [person, ...state.people].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  const phoneSaved = !phone || await saveContactPhone(person.id, phone);
  toast(phoneSaved ? "Socio agregado a la caja." : "El socio sí se agregó, pero el teléfono no quedó guardado en este dispositivo. Puedes volver a capturarlo desde Recordar.", phoneSaved ? "success" : "error"); form.reset();
  await refreshData();
}

async function createLoan(form) {
  if (!state.isDemo && state.loading) { toast("Espera a que termine la actualización antes de crear el préstamo.", "info"); return; }
  if (!state.isDemo && !isOnline()) { toast("Conéctate para confirmar el préstamo. No se guarda sin internet.", "error"); return; }
  let cycle = selectedCycle();
  const data = new FormData(form);
  const choice = String(data.get("person_choice") || "");
  let participantId = choice === "__new__" ? "" : choice;
  const newName = String(data.get("new_name") || "").trim();
  const newPhone = String(data.get("new_phone") || "").replace(/\D/g, "");
  const capital = moneyInputValue(data.get("capital"));
  const date = String(data.get("date"));
  const method = String(data.get("method"));
  if (!isSaturday(date)) { toast("La fecha de entrega debe ser sábado.", "error"); return; }
  if (date > todayMx()) { toast("No puedes registrar una entrega de dinero en una fecha futura.", "error"); return; }
  if (!choice) { toast("Elige un contacto o agrega uno nuevo.", "error"); return; }
  if (choice === "__new__" && !newName) { toast("Escribe el nombre del nuevo contacto.", "error"); return; }
  if (newPhone && (newPhone.length < 10 || newPhone.length > 15)) { toast("Revisa el teléfono e incluye la lada del país.", "error"); return; }
  if (!Number.isFinite(capital) || capital <= 0 || capital > MAX_DB_AMOUNT) { toast("El capital debe estar dentro del límite permitido y tener hasta dos decimales.", "error"); return; }
  if (!window.confirm(`Confirma el préstamo:\n\nContacto: ${choice === "__new__" ? newName : participantName(participantId)}\nCapital: ${money(capital)}\nRédito: 5% por cada 15 días completos sobre el capital pendiente\nPrimer cobro de réditos: después de 15 días\nEntrega: ${dateText(date)}\n\nLos réditos no se suman al capital. ¿Continuar?`)) return;
  if ((!cycle || !cycle.activo) && !state.isDemo) {
    const { error } = await supabase.rpc("asegurar_caja_automatica");
    if (error) { toast(friendlyError(error), "error"); return; }
    await refreshData();
    cycle = selectedCycle();
  }
  if (!cycle?.activo) { toast("La temporada se abrirá automáticamente al registrar la primera operación.", "error"); return; }
  const validation = validateSaturdayAndCycle(date, cycle, "La fecha de entrega");
  if (validation) { toast(friendlyError({ message: validation }), "error"); return; }
  const weeks = Math.floor((Date.parse(`${cycle.fecha_fin}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / (7 * 86400000));
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 52) { toast("El préstamo debe entregarse antes del último sábado para que haya tiempo de liquidarlo.", "error"); return; }
  if (choice === "__new__") {
    const existing = state.people.find((person) => person.tipo === "externo" && normalizedPersonName(person.nombre) === normalizedPersonName(newName));
    if (existing) participantId = existing.id;
    else if (state.isDemo) {
      const person = { id: crypto.randomUUID(), owner_id: state.user.id, nombre: newName, tipo: "externo", estatus: "activo", limite_credito: Number(capital.toFixed(2)) };
      state.people.push(person);
      participantId = person.id;
      if (newPhone) state.contactPhones[person.id] = newPhone;
    } else {
      const signature = JSON.stringify([cycle.id, normalizedPersonName(newName), Number(capital.toFixed(2)), date, method]);
      let attempt;
      try { attempt = await getLoanAttempt(signature); }
      catch (error) { toast(friendlyError(error), "error"); return; }
      const request = {
        p_nombre: newName, p_contacto_id: attempt.p_contacto_id, p_ciclo_id: cycle.id,
        p_capital: Number(capital.toFixed(2)), p_plazo_semanas: weeks,
        p_fecha_desembolso: date, p_metodo_pago: method, p_prestamo_id: attempt.p_prestamo_id, p_nota: null
      };
      try {
        const { data: created, error } = await supabase.rpc("crear_prestamo_con_contacto", request);
        if (error) {
          if (isDefinitiveServerRejection(error)) await clearLoanAttempt(state.user.id);
          throw error;
        }
        if (!created?.participante_id || !created?.prestamo_id) throw new Error("Supabase no confirmó el préstamo y su contacto.");
        participantId = created.participante_id;
        await clearLoanAttempt(state.user.id);
        await refreshData();
        if (newPhone && !await saveContactPhone(participantId, newPhone)) toast("El préstamo y el contacto se guardaron. El teléfono no quedó guardado en este dispositivo; puedes capturarlo después.", "error");
        else toast("El préstamo y el contacto se guardaron juntos.", "success");
        state.showLoanForm = false;
        state.view = "prestamos";
        renderShell();
        return;
      } catch (error) {
        if (isNetworkError(error)) {
          toast("No se confirmó la respuesta. El folio quedó guardado; vuelve a enviar exactamente los mismos datos para confirmar sin duplicar.", "error");
        } else toast(friendlyError(error), "error");
        return;
      }
    }
  }
  const participant = state.people.find((person) => person.id === participantId);
  if (!participant || participant.estatus !== "activo") { toast("Ese contacto no está disponible. Actualiza la información e intenta de nuevo.", "error"); return; }
  if (participant.tipo === "externo") {
    const outstandingCapital = sumMoney(state.loans.filter((loan) => loan.participante_id === participant.id && loan.estado === "activo"), (loan) => loanCapitalBalance(loan));
    if (addMoney(outstandingCapital, capital) > Number(participant.limite_credito || 0)) { toast(`Este préstamo rebasaría el límite de ${money(participant.limite_credito)} para esta persona.`, "error"); return; }
  }
  const payload = {
    p_ciclo_id: cycle.id,
    p_participante_id: participantId,
    p_capital: Number(capital.toFixed(2)),
    p_plazo_semanas: weeks,
    p_fecha_desembolso: date,
    p_metodo_pago: method,
    p_id: crypto.randomUUID(),
    p_nota: null
  };
  if (state.isDemo) { recordDemoLoan(payload, participant); return; }
  const record = { id: payload.p_id, action: "loan", owner_id: state.user.id, payload, created_at: nextQueuedAt(), status: "pending", last_error: null };
  try { await storePut("queue", record); } catch (error) { toast(friendlyError(error), "error"); return; }
  await refreshPending();
  await syncQueue();
  if (state.pending.some((item) => item.id === payload.p_id && item.status === "pending")) toast("No se confirmó la respuesta de la red. El préstamo quedó guardado con el mismo folio para volver a intentar.", "info");
}

async function cancelTransaction(id, button) {
  if (cancellingTransaction) return;
  const transaction = state.transactions.find((row) => row.id === id);
  if (!transaction || transaction.anulado) return;
  if (!state.isDemo && !isOnline()) { toast("Conéctate para anular un movimiento y guardar la explicación.", "error"); return; }
  const reason = await requestTextDialog({ title: "Anular movimiento", label: "Explica por qué se corrige", placeholder: "Escribe al menos cinco caracteres", submitLabel: "Continuar", multiline: true, maxLength: 1000 });
  if (reason === null) return;
  if (reason.trim().length < 5) { toast("La explicación debe tener al menos cinco caracteres.", "error"); return; }
  if (!window.confirm(`Se anulará este movimiento y se guardará la explicación en la bitácora. No se puede borrar después.\n\nMotivo: ${reason.trim()}\n\n¿Confirmas la anulación?`)) return;
  if (state.isDemo) { transaction.anulado = true; toast("Movimiento anulado solo en los datos de prueba.", "success"); renderShell(); return; }
  cancellingTransaction = true;
  if (button) { button.disabled = true; button.textContent = "Anulando…"; }
  try {
    const annulRpc = transaction.tipo_movimiento === "ahorro_semanal" ? "anular_aportacion_cualquier_dia" : "anular_transaccion";
    const { error } = await supabase.rpc(annulRpc, { p_transaccion_id: id, p_motivo: reason.trim() });
    if (error) { toast(friendlyError(error), "error"); return; }
    toast("Movimiento anulado y guardado en la bitácora.", "success");
    await refreshData();
  } catch (error) {
    if (isNetworkError(error)) {
      await refreshData();
      const latest = state.transactions.find((row) => row.id === id);
      toast(latest?.anulado
        ? "La anulación sí quedó guardada. El historial ya está actualizado."
        : "Se perdió la conexión mientras se anulaba. Revisa el historial antes de volver a intentarlo.", latest?.anulado ? "success" : "error");
    } else {
      toast(friendlyError(error), "error");
    }
  } finally {
    cancellingTransaction = false;
    if (button?.isConnected) { button.disabled = false; button.textContent = "Anular"; }
  }
}

async function closeSeason(form) {
  if (state.isDemo) { toast("La entrega está desactivada en el modo de prueba. No se envió nada a Supabase.", "info"); return; }
  if (state.actionBusy) return;
  state.actionBusy = true;
  try {
    if (!isOnline()) { toast("Conéctate para entregar la caja.", "error"); return; }
    const cycle = state.cycles.find((row) => row.activo);
    if (!cycle) { toast("No encontramos una caja abierta.", "error"); return; }
    if (!isSaturday(cycle.fecha_fin) || cycle.fecha_fin > todayMx()) { toast("La entrega estará disponible cuando llegue el último sábado de la temporada.", "error"); return; }
    const data = new FormData(form);
    const cash = moneyInputValue(data.get("cash"));
    const bank = moneyInputValue(data.get("bank"));
    const rawNote = String(data.get("note") || "");
    const note = rawNote.trim() || null;
    if ([cash, bank].some((value) => !Number.isFinite(value) || value < 0 || value > MAX_DB_AMOUNT)) { toast("Los saldos deben ser cero o mayores y tener máximo dos decimales.", "error"); return; }
    if (rawNote.length > 1000) { toast("La explicación no puede tener más de 1,000 caracteres.", "error"); return; }
    const pending = state.pending.filter((item) => item.payload.p_ciclo_id === cycle.id);
    if (pending.length) { toast(`Hay ${pending.length} movimiento${pending.length === 1 ? "" : "s"} sin enviar. Sincronízalos o revísalos antes de entregar.`, "error"); return; }
    const unpaid = openLoans(cycle.id);
    if (unpaid.length) { toast(`Quedan ${unpaid.length} préstamo${unpaid.length === 1 ? "" : "s"} por cobrar. Registra los pagos antes de entregar.`, "error"); return; }
    const savings = sumMoney(state.transactions.filter((tx) => tx.ciclo_id === cycle.id && tx.tipo_movimiento === "ahorro_semanal" && !tx.anulado), (tx) => tx.monto);
    if (savings <= 0) { toast("Aún no hay aportaciones para calcular el reparto.", "error"); return; }
    if (!state.expectedBalances) { toast("No pudimos calcular los saldos esperados. Actualiza la pantalla e intenta de nuevo.", "error"); return; }
    const discrepancy = Math.abs(cash - state.expectedBalances.efectivo) > 10 || Math.abs(bank - state.expectedBalances.transferencias) > 10;
    if (discrepancy && (!note || note.length < 5)) { toast("La diferencia supera $10. Escribe una explicación de al menos cinco caracteres.", "error"); return; }
    const largeNote = Math.max(cash, bank) >= LARGE_AMOUNT_CONFIRMATION ? "\n\nEl saldo es alto. Confirma que las cifras estén bien capturadas." : "";
    if (!window.confirm(`Vas a entregar “${cycle.nombre}” con un solo conteo final.\n\nEfectivo contado: ${money(cash)}\nEfectivo esperado: ${money(state.expectedBalances.efectivo)}\nBanco contado: ${money(bank)}\nBanco esperado: ${money(state.expectedBalances.transferencias)}${note ? `\nExplicación: ${note}` : ""}\n\nSe guardará el resultado y el reparto proporcional en el historial. No se puede deshacer.${largeNote}\n\n¿Confirmas la entrega?`)) return;
    const { error } = await supabase.rpc("cerrar_temporada_final", { p_ciclo_id: cycle.id, p_efectivo_fisico_real: Number(cash.toFixed(2)), p_saldo_banco_real: Number(bank.toFixed(2)), p_nota_ajuste: note });
    if (error) { toast(friendlyError(error), "error"); return; }
    toast("Temporada entregada. El conteo final y el reparto quedaron guardados en el historial.", "success");
    state.view = "temporadas";
    await refreshData();
  } finally {
    state.actionBusy = false;
    if (state.session) renderShell();
  }
}

async function logout() {
  if (state.isDemo) { state.isDemo = false; await startSession(null); toast("Saliste del modo de prueba.", "success"); return; }
  if (queueCount() && !window.confirm(`Hay ${queueCount()} registro${queueCount() === 1 ? "" : "s"} sin enviar. Seguirán guardados en este teléfono; vuelve a entrar con la misma cuenta para sincronizarlos. ¿Quieres salir?`)) return;
  try {
    const { error } = await supabase.auth.signOut({ scope: "local" });
    if (error) { toast("No se pudo cerrar la sesión en este dispositivo. Intenta otra vez.", "error"); return; }
    await startSession(null);
  } catch (error) {
    toast(friendlyError(error), "error");
  }
}

function handleClick(event) {
  if (event.target.matches("[data-drawer-backdrop]")) { state.menuOpen = false; renderShell(); return; }
  if (event.target.matches("[data-whatsapp-backdrop]")) { state.whatsappPersonId = null; renderShell(); return; }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  if (action === "demo-login") {
    if (enteringDemo) return;
    button.disabled = true;
    button.textContent = "Preparando ejemplo…";
    void submitDemoLogin();
    return;
  }
  if (action === "toggle-menu") { state.menuOpen = !state.menuOpen; renderShell(); return; }
  if (action === "request-password-reset") {
    const email = String(authScreen.querySelector('[name="email"]')?.value || "").trim();
    renderPasswordResetRequest("", email);
    requestAnimationFrame(() => authScreen.querySelector('[name="email"]')?.focus());
    return;
  }
  if (action === "back-to-login") {
    const email = String(authScreen.querySelector('[name="email"]')?.value || "").trim();
    renderLogin("", email);
    return;
  }
  if (action === "reset-demo") { resetDemoData(); return; }
  if (action === "close-menu") { state.menuOpen = false; renderShell(); return; }
  if (action === "navigate") { state.view = button.dataset.view || "inicio"; state.menuOpen = false; if (state.view === "movimientos") state.statementPersonId = null; else state.showMovementForm = false; renderShell(); if (state.view === "temporadas" && isOnline()) refreshData(); return; }
  if (action === "general-movements") { state.statementPersonId = null; state.view = "movimientos"; state.showMovementForm = false; renderShell(); return; }
  if (action === "clear-person-statement") { state.statementPersonId = null; renderShell(); return; }
  if (action === "new-movement") { state.showMovementForm = true; state.selectedPersonId = null; renderShell(); return; }
  if (action === "show-statement") { state.showMovementForm = false; state.selectedPersonId = null; renderShell(); return; }
  if (action === "logout") { logout(); return; }
  if (action === "sync") { syncQueue(); return; }
  if (action === "cancel-tx") { cancelTransaction(button.dataset.id, button); return; }
  if (action === "close-cycle") { state.view = "temporadas"; renderShell(); return; }
  if (action === "toggle-person-form") { state.showPersonForm = !state.showPersonForm; renderShell(); return; }
  if (action === "toggle-loan-form") { state.showLoanForm = !state.showLoanForm; if (!state.showLoanForm) state.loanPersonChoice = ""; renderShell(); return; }
  if (action === "collection-back") { state.view = state.collectionReturnView || "alertas"; state.collectionPersonId = null; state.selectedLoanForPayment = null; state.collectionDate = null; renderShell(); return; }
  if (action === "collect-person") {
    const person = state.people.find((row) => row.id === button.dataset.person);
    if (!person) { toast("No encontramos ese contacto. Actualiza la información e intenta de nuevo.", "error"); return; }
    state.collectionReturnView = state.view;
    state.collectionPersonId = person.id;
    state.selectedLoanForPayment = button.dataset.loan || null;
    state.collectionDate = null;
    state.view = "cobrar"; state.menuOpen = false; renderShell(); return;
  }
  if (action === "loan-person") { state.loanPersonChoice = button.dataset.person; state.showLoanForm = true; state.view = "prestamos"; state.menuOpen = false; renderShell(); return; }
  if (action === "whatsapp") { state.whatsappPersonId = button.dataset.person; renderShell(); return; }
  if (action === "remind-whatsapp") { const person = state.people.find((row) => row.id === button.dataset.person); if (person) whatsappLink(person, dueReminderMessage(person)); return; }
  if (action === "whatsapp-template") { const person = state.people.find((row) => row.id === button.dataset.person); const template = person ? whatsappTemplates(person)[Number(button.dataset.template)] : null; if (person && template) whatsappLink(person, template.text); state.whatsappPersonId = null; renderShell(); return; }
  if (action === "close-whatsapp") { state.whatsappPersonId = null; renderShell(); return; }
  if (action === "edit-frequency") { state.frequencyEditorPersonId = state.frequencyEditorPersonId === button.dataset.person ? null : button.dataset.person; renderShell(); return; }
  if (action === "open-contact-calendar") { state.calendarPersonId = button.dataset.person; state.view = "calendario-contacto"; renderShell(); return; }
  if (action === "calendar-contact-back") { state.view = "personas"; state.selectedPersonId = state.calendarPersonId; renderShell(); return; }
  if (action === "toggle-person") { state.selectedPersonId = state.selectedPersonId === button.dataset.id ? null : button.dataset.id; if (!state.selectedPersonId) state.calendarPersonId = null; renderShell(); return; }
  if (action === "person-filter") { state.personFilter = button.dataset.filter || "all"; renderShell(); return; }
  if (action === "toggle-calendar") { state.selectedPersonId = button.dataset.person; state.calendarPersonId = state.calendarPersonId === button.dataset.person ? null : button.dataset.person; renderShell(); return; }
  if (action === "calendar-week") {
    state.calendarCycleId = button.dataset.cycle || state.calendarCycleId || selectedCycle()?.id || null;
    state.calendarWeek = button.dataset.saturday || "";
    const weekIndex = calendarWeeks(state.cycles.find((item) => item.id === state.calendarCycleId)).find((week) => week.saturday === state.calendarWeek)?.index;
    if (weekIndex) history.replaceState(null, "", `#S${weekIndex}`);
    state.view = "calendario"; renderShell(); return;
  }
  if (action === "calendar-collect") {
    const personId = button.dataset.person || document.querySelector("#calendar-quick-person")?.value;
    const person = state.people.find((row) => row.id === personId);
    if (!person) { toast("Elige a la persona para registrar el pago.", "info"); return; }
    state.collectionReturnView = "calendario";
    state.collectionPersonId = person.id;
    state.selectedLoanForPayment = button.dataset.loan || null;
    state.collectionDate = button.dataset.saturday || state.calendarWeek || todayMx();
    state.view = "cobrar"; state.menuOpen = false; renderShell(); return;
  }
  if (action === "close-calendar") { state.calendarPersonId = null; renderShell(); return; }
  if (action === "toggle-missed-week") { setMissedWeek(button.dataset.person, button.dataset.saturday, !missedWeek(button.dataset.person, button.dataset.saturday)); state.selectedPersonId = button.dataset.person; state.calendarPersonId = button.dataset.person; renderShell(); return; }
  if (action === "person-movements") { state.selectedPersonId = button.dataset.id; state.statementPersonId = button.dataset.id; state.view = "movimientos"; state.showMovementForm = false; renderShell(); return; }
  if (action === "select-cycle") { state.selectedCycleId = button.dataset.id; state.view = "inicio"; renderShell(); if (isOnline()) refreshData(); return; }
  if (action === "discard-queue") {
    const item = state.pending.find((row) => row.id === button.dataset.id);
    if (!item || item.status !== "blocked") { toast("Solo puedes quitar un movimiento que el servidor rechazó.", "error"); return; }
    const conflict = /p_id ya fue usado/i.test(String(item.last_error || ""));
    const confirmMessage = conflict
      ? "Supabase ya guarda un movimiento con este folio y datos distintos. Quitar esta copia solo la elimina de este teléfono; no borra ni modifica el movimiento que ya está en Supabase. Revisa el historial antes de continuar. ¿Quitar esta copia?"
      : "¿Quitar este movimiento guardado de este dispositivo? No se enviará al servidor.";
    if (!window.confirm(confirmMessage)) return;
    storeDelete("queue", button.dataset.id).then(refreshPending).catch((error) => toast(friendlyError(error), "error")); return;
  }
  if (action === "retry-queue") {
    const item = state.pending.find((row) => row.id === button.dataset.id);
    if (!item || item.status !== "blocked" || /p_id ya fue usado/i.test(String(item.last_error || ""))) { toast("Este folio necesita revisarse antes de volver a enviarse.", "error"); return; }
    storePut("queue", { ...item, status: "pending", last_error: null }).then(refreshPending).then(syncQueue).catch((error) => toast(friendlyError(error), "error")); return;
  }
}

async function handleSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (form.dataset.busy === "true") return;
  if (state.loading && ["movement-form", "person-form", "loan-form", "collection-form", "final-reconcile-form"].includes(form.id)) { toast("Estamos actualizando los datos de la caja. Espera un momento y vuelve a guardar.", "info"); return; }
  if (state.syncing && !["login-form", "password-form", "profile-password-form", "password-reset-request-form"].includes(form.id)) { toast("Espera a que termine la sincronización antes de guardar otra cosa.", "info"); return; }
  form.dataset.busy = "true";
  const button = form.querySelector("button[type=submit]");
  const oldLabel = button?.textContent || "Guardar";
  const busyLabel = form.id === "login-form" ? "Entrando…" : form.id === "password-reset-request-form" ? "Enviando enlace…" : form.id === "loan-form" ? "Confirmando préstamo…" : form.id === "final-reconcile-form" ? "Entregando temporada…" : "Guardando…";
  if (button) { button.disabled = true; button.textContent = busyLabel; }
  try {
    if (form.id === "login-form") await submitLogin(form);
    else if (form.id === "password-reset-request-form") await requestPasswordReset(new FormData(form).get("email"));
    else if (form.id === "password-form") await submitPasswordChange(form);
    else if (form.id === "password-recovery-form") await submitPasswordRecovery(form);
    else if (form.id === "profile-password-form") await changeProfilePassword(form);
    else if (form.id === "movement-form") await saveMovement(form);
    else if (form.id === "person-form") await createPerson(form);
    else if (form.id === "loan-form") await createLoan(form);
    else if (form.id === "collection-form") await saveCollection(form);
    else if (form.id === "final-reconcile-form") await closeSeason(form);
    else if (form.id === "search-person-form") { state.personSearch = String(new FormData(form).get("query") || "").trim(); renderShell(); }
    else if (form.id === "calendar-jump-form") {
      const number = Number(String(new FormData(form).get("week") || "").replace(/\D/g, ""));
      const cycle = state.cycles.find((item) => item.id === state.calendarCycleId) || selectedCycle();
      const target = calendarWeeks(cycle).find((week) => week.index === number);
      if (!target) toast("No encontramos esa semana en esta caja. Revisa el número e intenta de nuevo.", "error");
      else { state.calendarCycleId = cycle.id; state.calendarWeek = target.saturday; state.calendarMonth = target.saturday.slice(0, 7); history.replaceState(null, "", `#S${target.index}`); renderShell(); }
    }
    else if (form.dataset.queueCorrection) await correctQueuedItem(form);
  } catch (error) {
    toast(friendlyError(error), "error");
  } finally {
    if (form.isConnected) {
      form.dataset.busy = "false";
      if (button?.isConnected) { button.disabled = false; button.textContent = oldLabel; }
    }
  }
}

appScreen.addEventListener("click", handleClick);
appScreen.addEventListener("submit", handleSubmit);
authScreen.addEventListener("click", handleClick);
authScreen.addEventListener("submit", handleSubmit);
appScreen.addEventListener("change", (event) => {
  if (event.target.matches("#movement-kind")) personForKind(event.target.value);
  if (event.target.matches('[name="person_choice"]')) {
    state.loanPersonChoice = event.target.value;
    const block = document.querySelector("#loan-new-contact");
    const name = document.querySelector('[name="new_name"]');
    block?.classList.toggle("hidden", state.loanPersonChoice !== "__new__");
    if (name) name.required = state.loanPersonChoice === "__new__";
  }
  if (event.target.matches("#statement-month")) { state.selectedStatementMonth = event.target.value; renderShell(); }
  if (event.target.matches("#calendar-cycle")) { state.calendarCycleId = event.target.value; state.calendarWeek = ""; state.calendarMonth = ""; renderShell(); }
  if (event.target.matches("#calendar-month")) { state.calendarMonth = event.target.value; renderShell(); }
  if (event.target.matches("#contact-frequency")) { updateContactFrequency(event.target.dataset.person, event.target.value); }
  if (event.target.matches("#movement-loan")) {
    const chosen = event.target.selectedOptions[0]?.dataset.person;
    const person = document.querySelector("#movement-person");
    if (person && chosen) person.value = chosen;
  }
  if (event.target.matches("#collection-loan, #collection-loan-amount, [name=loan_mode]")) updateCollectionPreview();
});

appScreen.addEventListener("input", (event) => {
  const field = event.target;
  if (field.matches("[data-money-input]")) {
    const raw = field.value.replace(/[^\d.]/g, "");
    const [integerPart = "", ...decimalParts] = raw.split(".");
    const integer = integerPart.slice(0, 10);
    const decimals = decimalParts.join("").slice(0, 2);
    field.value = decimalParts.length ? `${integer}.${decimals}` : integer;
  }
  if (field.matches("#collection-loan-amount, [name=savings]")) updateCollectionPreview();
});

appScreen.addEventListener("focusout", (event) => {
  const field = event.target;
  if (!field.matches("[data-money-input]") || !field.value.trim()) return;
  const amount = moneyInputValue(field.value);
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_DB_AMOUNT) return;
  field.value = new Intl.NumberFormat("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  if (field.matches("#collection-loan-amount, [name=savings]")) updateCollectionPreview();
});

window.addEventListener("online", () => { renderShell(); if (state.user) syncQueue(); });
window.addEventListener("offline", () => renderShell());
window.addEventListener("focus", () => verifyAccessOnReturn());
window.addEventListener("pageshow", () => verifyAccessOnReturn());
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") verifyAccessOnReturn(); });
window.addEventListener("storage", (event) => { if (event.key === "mi-caja-queue-change" && state.user) refreshPending(); });

supabase.auth.onAuthStateChange((event, session) => {
  if (event === "PASSWORD_RECOVERY") {
    setPasswordRecovery(true);
    state.session = session;
    state.user = session?.user || null;
    renderPasswordRecovery();
    return;
  }
  // Supabase emits INITIAL_SESSION with the browser's remembered token.
  // It must never open private screens by itself; initialize() clears that
  // local token and the user must submit the login form on each fresh load.
  if (event === "INITIAL_SESSION" || authBootstrap) return;
  if (state.isDemo || enteringDemo) return;
  if (event === "SIGNED_OUT") {
    if (state.user || state.session) startSession(null);
    return;
  }
  // Ignore a login made in another tab. The login form in this page handles
  // its own signInWithPassword result and is the only path into the app.
  if (!state.user) return;
  queueMicrotask(() => {
    if (session?.user?.id !== state.user?.id || !session) startSession(session?.user?.id === state.user?.id ? session : null);
    else { state.session = session; state.user = session.user; }
  });
});

async function verifyAccessOnReturn() {
  if (!state.user || state.isDemo || state.passwordRecovery || document.visibilityState === "hidden" || verifyingAccess) return;
  if (!isOnline()) { renderShell(); return; }
  verifyingAccess = true;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error) {
      if (isNetworkError(error)) { renderShell(); return; }
      await startSession(null);
      renderLogin("No pudimos comprobar tu acceso. Inicia sesión de nuevo.");
      return;
    }
    if (!data.user) { await startSession(null); return; }
    state.user = data.user;
    state.session = { ...state.session, user: data.user };
    const { data: mustChange, error: gateError } = await supabase.rpc("mi_caja_requiere_cambio_contrasena");
    if (gateError) {
      if (isNetworkError(gateError)) { renderShell(); return; }
      await startSession(null);
      renderLogin("No pudimos confirmar el estado de tu acceso. Inicia sesión de nuevo.", data.user.email || "");
      return;
    }
    state.mustChangePassword = mustChange === true;
    state.accessConfirmed = !state.mustChangePassword;
    verifyingAccess = false;
    if (state.mustChangePassword) renderPasswordChange();
    else { renderShell(); await refreshData(); }
  } catch (error) {
    if (isNetworkError(error)) renderShell();
    else {
      state.accessConfirmed = false;
      state.mustChangePassword = false;
      await startSession(null);
      renderLogin("No pudimos comprobar tu acceso. Revisa tu conexión e inicia sesión de nuevo.");
    }
  }
  finally { verifyingAccess = false; }
}

async function initialize() {
  try {
    appScreen.classList.add("hidden");
    if (state.passwordRecovery) {
      // Recovery links carry a short lived session and must remain usable.
      const { data, error } = await supabase.auth.getSession();
      if (error) throw error;
      await startSession(data.session);
    } else {
      renderLogin();
      // Remove a session restored by the browser so opening the app cannot
      // silently bypass the email/password screen. This is local sign-out only.
      const { error } = await supabase.auth.signOut({ scope: "local" });
      if (error) throw error;
      await startSession(null);
    }
  } catch {
    await startSession(null);
    if (!state.passwordRecovery) renderLogin("No pudimos preparar el acceso. Recarga la página e inicia sesión de nuevo.");
  } finally {
    authBootstrap = false;
  }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
}

initialize();

async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch { /* El navegador conserva el almacenamiento como mejor esfuerzo. */ }
}
