/**
 * La Academia · función de servidor (academia)
 * ============================================
 * Único punto que habla con Dropbox y con las colecciones `academia*` de
 * Firestore. La web NUNCA ve el token de Dropbox: vive aquí como secreto.
 *
 * Seguridad (honesta, sin cuentas por persona):
 *  - El navegador debe venir de la web del Lab (cabecera Origin).
 *  - NO hay clave de acceso: se confía en que el Lab es un entorno de acceso
 *    controlado. El endpoint es público, así que cualquiera que conozca su URL
 *    y falsee la cabecera Origin (curl, no un navegador) podría usarlo.
 *    Si algún día hace falta cerrarlo: verificar el ID token de Firebase Auth.
 *  - El nombre del usuario (Carlos, Bruno, Pedro) es una declaración, no una
 *    identidad verificada: sirve para firmar subidas y comentarios.
 *  - Las reglas de Firestore del proyecto siguen abiertas: mientras no se
 *    publiquen reglas reales, las colecciones academia* son accesibles
 *    directamente por quien conozca la clave pública de Firebase. Los datos
 *    son de baja sensibilidad (fichas y comentarios), pero no están blindados.
 *
 * "Borrar" mueve a _papelera (cualquiera puede restaurar). El borrado
 * definitivo solo lo hace Carlos y exige un PIN que vive en el servidor como
 * secreto (ACADEMIA_PIN_CARLOS); tras 5 fallos seguidos se bloquea 15 minutos.
 * Dropbox conserva por su cuenta los archivos eliminados durante su periodo de
 * recuperación: borrar aquí no garantiza que desaparezcan de Dropbox al instante.
 */
"use strict";

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("node:crypto");
const C = require("./academia-core");

const DROPBOX_REFRESH_TOKEN = defineSecret("DROPBOX_REFRESH_TOKEN");
const ACADEMIA_PIN_CARLOS = defineSecret("ACADEMIA_PIN_CARLOS");
const APP_KEY = "myo4q3uz371fn0a"; // público (PKCE): el mismo de analisis.html y conectar_dropbox.py

const COL_CLIPS = "academiaClips";
const COL_LISTAS = "academiaListas";
const COL_USO = "academiaUso";
const COL_AUDITORIA = "academiaAuditoria";
const MAX_FALLOS_PIN = 5;
const BLOQUEO_PIN_MS = 15 * 60 * 1000;

class ErrorAcademia extends Error {
  constructor(codigo, mensaje) { super(mensaje); this.codigo = codigo; }
}
const malPedido = (m) => new ErrorAcademia("invalid-argument", m);
const noExiste = (m) => new ErrorAcademia("not-found", m);

const limpiar = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const texto = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

/* ═════════════ Dropbox ═════════════ */
function crearDropbox({ refreshToken, appKey = APP_KEY, fetchFn = (...a) => fetch(...a), ahora = () => Date.now() }) {
  let token = null;
  let expira = 0;

  async function acceso(forzar) {
    if (!forzar && token && ahora() < expira) return token;
    const r = await fetchFn("https://api.dropbox.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: appKey }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      throw new ErrorAcademia("failed-precondition",
        "Dropbox ha rechazado la conexión (" + (j.error_description || j.error || r.status) + "). Hay que volver a conectarlo con conectar_dropbox.py.");
    }
    token = j.access_token;
    expira = ahora() + (Number(j.expires_in) || 14400) * 1000 - 60000;
    return token;
  }

  async function rpc(endpoint, cuerpo, reintento = false) {
    const tk = await acceso(reintento);
    const r = await fetchFn("https://api.dropboxapi.com/2/" + endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + tk, "Content-Type": "application/json" },
      body: JSON.stringify(cuerpo),
    });
    if (r.status === 401 && !reintento) return rpc(endpoint, cuerpo, true);
    const crudo = await r.text();
    let j;
    try { j = crudo ? JSON.parse(crudo) : {}; } catch (e) { j = { error_summary: crudo.slice(0, 200) }; }
    if (!r.ok) {
      const resumen = String(j.error_summary || r.status);
      if (/not_found/.test(resumen)) throw Object.assign(noExiste("Dropbox no encuentra ese archivo o carpeta."), { resumen });
      if (/conflict/.test(resumen)) throw Object.assign(new ErrorAcademia("already-exists", "Ya existe un archivo o carpeta con ese nombre."), { resumen });
      if (/insufficient_scope|missing_scope/.test(resumen)) {
        throw Object.assign(new ErrorAcademia("failed-precondition",
          "La app de Dropbox no tiene permisos suficientes (" + resumen + "). Activa files.content.write y files.content.read en su panel y vuelve a conectar."), { resumen });
      }
      throw Object.assign(new ErrorAcademia("internal", "Dropbox: " + resumen.slice(0, 160)), { resumen });
    }
    return j;
  }

  return {
    async listarVideos() {
      let r;
      try { r = await rpc("files/list_folder", { path: C.ROOT, recursive: true, limit: 2000 }); }
      catch (e) {
        if (e.codigo === "not-found") throw noExiste("No encuentro la carpeta " + C.ROOT + " en Dropbox.");
        throw e;
      }
      let entradas = r.entries || [];
      while (r.has_more) {
        r = await rpc("files/list_folder/continue", { cursor: r.cursor });
        entradas = entradas.concat(r.entries || []);
      }
      return entradas
        .filter((e) => e[".tag"] === "file" && C.esVideo(e.name) && !C.enPapelera(e.path_lower) && C.coleccionDeRuta(e.path_lower))
        .map((e) => ({
          id: e.id, name: e.name, path_lower: e.path_lower, path_display: e.path_display,
          size: e.size, client_modified: e.client_modified, server_modified: e.server_modified,
          coleccion: C.coleccionDeRuta(e.path_lower),
        }));
    },
    async enlaceTemporal(idODir) { return rpc("files/get_temporary_link", { path: idODir }); },
    /** Enlace público de Dropbox con dl=1 (fuerza la descarga). Reutiliza el que ya exista. */
    async enlaceDescarga(id) {
      const aDescarga = (u) => (/[?&]dl=\d/.test(u) ? u.replace(/([?&])dl=\d/, "$1dl=1") : u + (u.includes("?") ? "&" : "?") + "dl=1");
      const sinPermiso = (e) => /insufficient_scope|missing_scope/.test(e.resumen || "");
      const faltaScope = () => new ErrorAcademia("failed-precondition",
        "La app de Dropbox no tiene el permiso sharing.write (ni sharing.read). Actívalo en su panel y vuelve a conectar.");
      let url = "";
      try {
        url = (await rpc("sharing/create_shared_link_with_settings", { path: id, settings: { requested_visibility: "public", access: "viewer" } })).url;
      } catch (e) {
        if (sinPermiso(e)) throw faltaScope();
        if (/shared_link_already_exists/.test(e.resumen || "")) url = "";
        else if (/settings_error|not_allowed|policy|disallowed/.test(e.resumen || "")) {
          // cuentas de equipo con la visibilidad restringida: se reintenta sin forzarla
          try { url = (await rpc("sharing/create_shared_link_with_settings", { path: id })).url; }
          catch (e2) { if (sinPermiso(e2)) throw faltaScope(); if (!/shared_link_already_exists/.test(e2.resumen || "")) throw e2; }
        } else throw e;
      }
      if (!url) {
        let l;
        try { l = await rpc("sharing/list_shared_links", { path: id, direct_only: true }); }
        catch (e) { if (sinPermiso(e)) throw faltaScope(); throw e; }
        url = ((l.links || [])[0] || {}).url || "";
      }
      if (!url) throw new ErrorAcademia("internal", "Dropbox no ha devuelto un enlace de descarga.");
      return aDescarga(url);
    },
    async enlaceSubida(ruta) {
      const r = await rpc("files/get_temporary_upload_link", {
        commit_info: { path: ruta, mode: "add", autorename: false, mute: true }, duration: 14400,
      });
      return r.link;
    },
    async metadatos(idORuta) { return rpc("files/get_metadata", { path: idORuta }); },
    async crearCarpeta(ruta) {
      try { await rpc("files/create_folder_v2", { path: ruta, autorename: false }); }
      catch (e) { if (e.codigo !== "already-exists") throw e; }
    },
    /** Borra el archivo (Dropbox lo guarda en sus «archivos eliminados» durante su periodo de recuperación). */
    async eliminar(ruta) { await rpc("files/delete_v2", { path: ruta }); },
    async mover(desde, hasta) {
      const r = await rpc("files/move_v2", { from_path: desde, to_path: hasta, autorename: true });
      return r.metadata;
    },
  };
}

/* ═════════════ Fichas ═════════════ */
const CAMPOS_FICHA = ["coleccion", "momento", "abpTipo", "protagonista", "valoracion", "descripcion", "tags"];

function sanearFicha(entrada, base = {}) {
  const f = {};
  for (const k of CAMPOS_FICHA) if (base[k] !== undefined) f[k] = base[k];
  const e = entrada || {};
  if ("coleccion" in e) f.coleccion = texto(e.coleccion, 20);
  if ("momento" in e) f.momento = texto(e.momento, 5).toUpperCase();
  if ("abpTipo" in e) f.abpTipo = texto(e.abpTipo, 20);
  if ("protagonista" in e) f.protagonista = texto(e.protagonista, 10);
  if ("valoracion" in e) f.valoracion = texto(e.valoracion, 10);
  if ("descripcion" in e) f.descripcion = texto(e.descripcion, 120);
  if ("tags" in e) {
    const vistos = new Set();
    for (const t of Array.isArray(e.tags) ? e.tags : []) {
      const n = C.normalizarEtiqueta(t);
      if (n) vistos.add(n);
    }
    f.tags = [...vistos].slice(0, 12);
  }
  if (f.tags === undefined) f.tags = [];
  if (f.valoracion === undefined) f.valoracion = "";
  // Solo uno de los dos según la colección
  if (f.coleccion === "abp") f.momento = ""; else f.abpTipo = "";
  if (f.momento === undefined) f.momento = "";
  if (f.abpTipo === undefined) f.abpTipo = "";
  return f;
}

function fichaDeDoc(d) {
  const f = {};
  for (const k of CAMPOS_FICHA) f[k] = d[k];
  return f;
}

/** Renombra y/o mueve el archivo a su sitio canónico. Devuelve los metadatos finales. */
async function normalizarArchivo(ctx, meta, ficha) {
  const p = C.parsearNombre(meta.name);
  const fecha = p.conforme && p.fecha ? p.fecha : C.hoyISO(new Date(meta.server_modified || ctx.ahora()));
  const nombre = C.construirNombre(ficha, fecha, C.extension(meta.name) || "mp4");
  const carpeta = C.carpetaDe(ficha);
  const destino = carpeta + "/" + nombre;
  if (destino.toLowerCase() === String(meta.path_lower).toLowerCase()) return meta;
  await ctx.dbx.crearCarpeta(carpeta);
  return ctx.dbx.mover(meta.path_lower, destino);
}

/* ═════════════ Acciones ═════════════ */
async function cargarDoc(ctx, id) {
  const ref = ctx.db.collection(COL_CLIPS).doc(String(id || ""));
  const s = await ref.get();
  if (!s.exists) throw noExiste("Ese clip ya no existe.");
  return { ref, data: s.data() };
}

/** Recalcula contador y texto buscable de comentarios del clip. */
async function recalcularComentarios(ref) {
  const s = await ref.collection("comentarios").get();
  const lista = s.docs.map((x) => x.data());
  await ref.update({ nComentarios: lista.length, comentariosTexto: lista.map((c) => c.texto).join(" ").slice(0, 3000) });
  return lista.length;
}

/* Acciones de solo lectura que usa analisis.html para mostrar clips a los jugadores
   en un informe: no exigen nombre de usuario ni devuelven comentarios. */
const ACCIONES_PUBLICAS = new Set(["clipsInforme", "clipsInfo", "clipReproduccion", "clipDescarga"]);
const IDS_CLIP = /^[A-Za-z0-9_-]{1,120}$/;
const vistaClip = (id, c, conMiniatura) => limpiar({
  id, descripcion: c.descripcion || "", momento: c.momento || "", coleccion: c.coleccion || "",
  protagonista: c.protagonista || "", abpTipo: c.abpTipo || "", dur: c.dur || undefined,
  subidoPor: c.subidoPor || "", subidoEn: c.subidoEn || "",
  thumb: conMiniatura ? (c.thumb || undefined) : undefined,
});

/** Comprueba el PIN de Carlos con comparación en tiempo constante y bloqueo tras fallos seguidos. */
async function verificarPin(ctx, pin) {
  const esperado = String(ctx.pinCarlos || "");
  if (!esperado) throw new ErrorAcademia("failed-precondition", "El PIN de Carlos no está configurado en el servidor. Vuelve a ejecutar el script de despliegue.");
  const ref = ctx.db.collection(COL_USO).doc("pin");
  const s = await ref.get();
  const u = s.exists ? s.data() : {};
  const ahora = ctx.ahora().getTime();
  if (u.bloqueadoHasta && ahora < u.bloqueadoHasta) {
    const min = Math.ceil((u.bloqueadoHasta - ahora) / 60000);
    throw new ErrorAcademia("resource-exhausted", "Demasiados intentos con PIN incorrecto. Espera " + min + " min.");
  }
  const h = (x) => crypto.createHash("sha256").update(String(x)).digest();
  const bien = crypto.timingSafeEqual(h(texto(pin, 100)), h(esperado));
  if (bien) {
    if (u.fallos || u.bloqueadoHasta) await ref.set({ fallos: 0, bloqueadoHasta: 0 });
    return;
  }
  const fallos = (u.fallos || 0) + 1;
  const bloquear = fallos >= MAX_FALLOS_PIN;
  await ref.set({ fallos: bloquear ? 0 : fallos, bloqueadoHasta: bloquear ? ahora + BLOQUEO_PIN_MS : 0, ultimoFallo: ctx.ahora().toISOString() });
  throw new ErrorAcademia("permission-denied", bloquear
    ? "PIN incorrecto. Se bloquea el borrado definitivo durante 15 minutos."
    : "PIN incorrecto. " + (MAX_FALLOS_PIN - fallos === 1 ? "Te queda 1 intento." : "Te quedan " + (MAX_FALLOS_PIN - fallos) + " intentos."));
}

const ACCIONES = {
  async login() { return { ok: true, usuarios: C.USUARIOS }; },

  /** Lista de clips-archivo clasificados, para el selector del editor de informes. */
  async clipsInforme(ctx) {
    const snap = await ctx.db.collection(COL_CLIPS).get();
    const clips = snap.docs
      .map((x) => ({ id: x.id, c: x.data() }))
      .filter(({ c }) => !c.eliminado && c.origen === "archivo" && c.coleccion && c.dropboxId)
      .map(({ id, c }) => vistaClip(id, c, false));
    return { clips };
  },

  /** Datos básicos (y miniatura) de varios clips a la vez, para pintar un informe. */
  async clipsInfo(ctx, d) {
    const ids = (Array.isArray(d.ids) ? d.ids : []).map(String).filter((x) => IDS_CLIP.test(x)).slice(0, 40);
    const clips = {};
    await Promise.all(ids.map(async (id) => {
      const s = await ctx.db.collection(COL_CLIPS).doc(id).get();
      if (s.exists && !s.data().eliminado && s.data().origen === "archivo") clips[id] = vistaClip(id, s.data(), true);
    }));
    return { clips };
  },

  /** Enlace de descarga directa de un clip, creado solo cuando alguien pulsa «Descargar». */
  async clipDescarga(ctx, d) {
    if (!IDS_CLIP.test(String(d.id || ""))) throw malPedido("Falta el clip.");
    const { data } = await cargarDoc(ctx, d.id);
    if (data.eliminado || data.origen !== "archivo") throw noExiste("Ese clip ya no está disponible.");
    const meta = await ctx.dbx.metadatos(data.dropboxId);
    if (!C.coleccionDeRuta(meta.path_lower)) throw malPedido("Ese archivo no es de La Academia.");
    return { url: await ctx.dbx.enlaceDescarga(data.dropboxId), nombre: meta.name || "" };
  },

  /** Enlace temporal (4 h) para reproducir un clip desde un informe. */
  async clipReproduccion(ctx, d) {
    if (!IDS_CLIP.test(String(d.id || ""))) throw malPedido("Falta el clip.");
    const { data } = await cargarDoc(ctx, d.id);
    if (data.eliminado || data.origen !== "archivo") throw noExiste("Ese clip ya no está disponible.");
    const r = await ctx.dbx.enlaceTemporal(data.dropboxId);
    if (!r.metadata || !C.coleccionDeRuta(r.metadata.path_lower)) throw malPedido("Ese archivo no es de La Academia.");
    return { url: r.link, descripcion: data.descripcion || "" };
  },

  async listar(ctx) {
    const [archivos, snapClips, snapListas] = await Promise.all([
      ctx.dbx.listarVideos(),
      ctx.db.collection(COL_CLIPS).get(),
      ctx.db.collection(COL_LISTAS).get(),
    ]);
    const clips = snapClips.docs.map((d) => ({ ...d.data(), id: d.id })).filter((c) => !c.eliminado);
    const listas = snapListas.docs.map((d) => ({ ...d.data(), id: d.id }));
    const nPapelera = snapClips.docs.filter((d) => d.data().eliminado).length;
    return { archivos, clips, listas, nPapelera, usuarios: C.USUARIOS, ahora: ctx.ahora().toISOString() };
  },

  async urlReproduccion(ctx, d) {
    let dropboxId = null;
    if (d.id) {
      const { data } = await cargarDoc(ctx, d.id);
      if (data.origen !== "archivo") throw malPedido("Ese clip es un enlace, no un archivo.");
      dropboxId = data.dropboxId;
    } else if (/^id:[A-Za-z0-9_-]+$/.test(String(d.dropboxId || ""))) {
      dropboxId = d.dropboxId;
    } else throw malPedido("Falta el clip.");
    const r = await ctx.dbx.enlaceTemporal(dropboxId);
    // Solo se sirven archivos de La Academia, aunque alguien conozca otro id de Dropbox.
    if (!r.metadata || !C.coleccionDeRuta(r.metadata.path_lower)) throw malPedido("Ese archivo no es de La Academia.");
    return { url: r.link };
  },

  async prepararSubida(ctx, d) {
    const nombre = texto(d.nombre, 160);
    if (!C.esVideo(nombre) || /[\/\\]/.test(nombre)) throw malPedido("Nombre de archivo no válido.");
    const ficha = sanearFicha(d.ficha || {});
    const errores = C.validarFicha({ ...ficha, descripcion: ficha.descripcion || "x" });
    if (errores.length) throw malPedido(errores.join(" "));
    if (Number(d.tamano) > C.MAX_SUBIDA) throw malPedido("El archivo supera los 150 MB: comprímelo antes de subirlo.");
    const carpeta = C.carpetaDe(ficha);
    const ruta = carpeta + "/" + nombre;
    return { link: await ctx.dbx.enlaceSubida(ruta), ruta };
  },

  async registrar(ctx, d, usuario) {
    // Una subida por enlace temporal solo devuelve el hash del contenido, no el id:
    // el archivo se localiza por su ruta (la que dio prepararSubida) o por id.
    const porId = /^id:[A-Za-z0-9_-]+$/.test(String(d.dropboxId || ""));
    const porRuta = typeof d.ruta === "string" && d.ruta.toLowerCase().startsWith(C.ROOT.toLowerCase() + "/");
    if (!porId && !porRuta) throw malPedido("Falta el archivo de Dropbox.");
    let meta = await ctx.dbx.metadatos(porId ? d.dropboxId : d.ruta);
    if (meta[".tag"] !== "file" || !C.esVideo(meta.name)) throw malPedido("Eso no es un vídeo.");
    if (C.enPapelera(meta.path_lower) || !C.coleccionDeRuta(meta.path_lower)) throw malPedido("Ese archivo no está en La Academia.");
    const docId = C.docIdDeDropbox(meta.id);
    const ref = ctx.db.collection(COL_CLIPS).doc(docId);
    const previo = await ref.get();
    const base = previo.exists ? previo.data() : {};
    const ficha = sanearFicha(d.ficha || {}, base);
    const errores = C.validarFicha(ficha);
    if (errores.length) throw malPedido(errores.join(" "));
    if (d.normalizar) meta = await normalizarArchivo(ctx, meta, ficha);
    const doc = limpiar({
      ...base, ...ficha,
      id: docId, origen: "archivo", dropboxId: meta.id,
      ruta: meta.path_lower, nombreArchivo: meta.name,
      subidoPor: base.subidoPor || (C.USUARIOS.includes(d.subidoPor) ? d.subidoPor : usuario),
      subidoEn: base.subidoEn || meta.server_modified || ctx.ahora().toISOString(),
      thumb: typeof d.thumb === "string" && /^data:image\/jpeg;base64,/.test(d.thumb) && d.thumb.length < 40000 ? d.thumb : base.thumb,
      dur: Number.isFinite(Number(d.dur)) && Number(d.dur) > 0 && Number(d.dur) < 36000 ? Math.round(Number(d.dur)) : base.dur,
      nComentarios: base.nComentarios || 0,
      eliminado: false,
    });
    await ref.set(doc);
    return { clip: doc };
  },

  async registrarEnlace(ctx, d, usuario) {
    const info = C.plataformaDeUrl(d.url);
    if (!info) throw malPedido("Ese enlace no es de YouTube, X, Instagram, TikTok ni Facebook.");
    const dup = await ctx.db.collection(COL_CLIPS).where("clave", "==", info.clave).get();
    if (dup.docs.some((x) => !x.data().eliminado)) throw new ErrorAcademia("already-exists", "Ese enlace ya está en La Academia.");
    const ficha = sanearFicha(d.ficha || {});
    const errores = C.validarFicha(ficha);
    if (errores.length) throw malPedido(errores.join(" "));
    const id = "lnk_" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
    const doc = limpiar({
      ...ficha, id, origen: "enlace", url: info.url, clave: info.clave, plataforma: info.plataforma,
      idVideo: info.idVideo || undefined, embed: info.embed || undefined, miniatura: info.miniatura || undefined,
      autorOriginal: texto(d.autorOriginal, 80) || undefined,
      subidoPor: usuario, subidoEn: ctx.ahora().toISOString(), nComentarios: 0, eliminado: false,
    });
    await ctx.db.collection(COL_CLIPS).doc(id).set(doc);
    return { clip: doc };
  },

  async oembed(ctx, d) {
    const info = C.plataformaDeUrl(d.url);
    if (!info) throw malPedido("Ese enlace no es de una plataforma soportada.");
    const extra = await ctx.oembed(info).catch(() => ({}));
    return { plataforma: info.plataforma, embed: info.embed, miniatura: info.miniatura || null,
             seekable: !!info.seekable, titulo: extra.titulo || "", autor: extra.autor || "" };
  },

  async guardarFicha(ctx, d, usuario) {
    const { ref, data } = await cargarDoc(ctx, d.id);
    const ficha = sanearFicha(d.cambios || {}, fichaDeDoc(data));
    const errores = C.validarFicha(ficha);
    if (errores.length) throw malPedido(errores.join(" "));
    const cambios = { ...ficha, editadoPor: usuario, editadoEn: ctx.ahora().toISOString() };
    if (data.origen === "archivo" && d.normalizar === true) {
      const meta = await ctx.dbx.metadatos(data.dropboxId);
      const fin = await normalizarArchivo(ctx, meta, ficha);
      cambios.ruta = fin.path_lower;
      cambios.nombreArchivo = fin.name;
    }
    await ref.update(cambios);
    return { clip: { ...data, ...cambios } };
  },

  async papelera(ctx, d, usuario) {
    const ref = ctx.db.collection(COL_CLIPS).doc(String(d.id || ""));
    const snap = await ref.get();
    const ahora = ctx.ahora().toISOString();
    // Mueve el archivo a _papelera y devuelve dónde estaba y dónde queda (null si ya no existe en Dropbox).
    const aPapelera = async (idDropbox) => {
      try {
        const meta = await ctx.dbx.metadatos(idDropbox);
        if (!C.coleccionDeRuta(meta.path_lower)) throw malPedido("Ese archivo no es de La Academia.");
        await ctx.dbx.crearCarpeta(C.PAPELERA);
        const movido = await ctx.dbx.mover(meta.path_lower, C.PAPELERA + "/" + C.compacta(C.hoyISO(ctx.ahora())) + "_" + meta.name);
        return { id: meta.id, ruta: meta.path_lower, nombre: meta.name, enPapelera: movido && movido.path_lower };
      } catch (e) {
        if (e.codigo !== "not-found") throw e; // si ya no está en Dropbox, solo se retira de la biblioteca
        return null;
      }
    };
    if (!snap.exists) {
      // Archivo aún sin clasificar: no tiene ficha. Se crea una mínima para que aparezca en la papelera y se pueda restaurar.
      if (!/^id:[A-Za-z0-9_-]+$/.test(String(d.dropboxId || ""))) throw noExiste("Ese clip ya no existe.");
      const m = await aPapelera(d.dropboxId);
      if (!m) return { ok: true };
      const p = C.parsearNombre(m.nombre);
      const docId = C.docIdDeDropbox(m.id);
      await ctx.db.collection(COL_CLIPS).doc(docId).set(limpiar({
        id: docId, origen: "archivo", dropboxId: m.id, ruta: m.ruta, nombreArchivo: m.nombre,
        coleccion: C.coleccionDeRuta(m.ruta) || "video", momento: p.momento || "", abpTipo: p.abpTipo || "",
        protagonista: p.protagonista || "", descripcion: p.descripcion || m.nombre, tags: [], valoracion: "",
        subidoPor: "Carlos", subidoEn: ahora, nComentarios: 0,
        eliminado: true, eliminadoPor: usuario, eliminadoEn: ahora, rutaPapelera: m.enPapelera || undefined,
      }));
      return { ok: true };
    }
    const data = snap.data();
    const cambios = { eliminado: true, eliminadoPor: usuario, eliminadoEn: ahora };
    if (data.origen === "archivo") {
      const m = await aPapelera(data.dropboxId);
      if (m) { cambios.ruta = m.ruta; cambios.nombreArchivo = m.nombre; if (m.enPapelera) cambios.rutaPapelera = m.enPapelera; }
    }
    await ref.update(cambios);
    return { ok: true };
  },

  /** Clips en la papelera (los ve cualquiera del cuerpo técnico). */
  async papeleraListar(ctx) {
    const s = await ctx.db.collection(COL_CLIPS).where("eliminado", "==", true).get();
    const items = s.docs.map((x) => {
      const c = x.data();
      return limpiar({
        id: x.id, origen: c.origen, descripcion: c.descripcion || "", nombreArchivo: c.nombreArchivo || "",
        coleccion: c.coleccion || "", momento: c.momento || "", abpTipo: c.abpTipo || "", protagonista: c.protagonista || "",
        plataforma: c.plataforma, url: c.origen === "enlace" ? c.url : undefined,
        thumb: typeof c.thumb === "string" && c.thumb.length < 40000 ? c.thumb : undefined,
        subidoPor: c.subidoPor || "", eliminadoPor: c.eliminadoPor || "", eliminadoEn: c.eliminadoEn || "",
      });
    }).sort((a, b) => String(b.eliminadoEn).localeCompare(String(a.eliminadoEn)));
    return { items };
  },

  /** Enlace temporal para ver un clip que está en la papelera antes de decidir qué hacer con él. */
  async papeleraVer(ctx, d) {
    if (!IDS_CLIP.test(String(d.id || ""))) throw malPedido("Falta el clip.");
    const { data } = await cargarDoc(ctx, d.id);
    if (!data.eliminado || data.origen !== "archivo") throw noExiste("Ese clip no está en la papelera.");
    const r = await ctx.dbx.enlaceTemporal(data.dropboxId);
    if (!r.metadata || !C.enPapelera(r.metadata.path_lower)) throw malPedido("Ese archivo no está en la papelera de La Academia.");
    return { url: r.link };
  },

  async papeleraRestaurar(ctx, d, usuario) {
    if (!IDS_CLIP.test(String(d.id || ""))) throw malPedido("Falta el clip.");
    const { ref, data } = await cargarDoc(ctx, d.id);
    if (!data.eliminado) throw malPedido("Ese clip no está en la papelera.");
    const cambios = { eliminado: false, restauradoPor: usuario, restauradoEn: ctx.ahora().toISOString() };
    if (data.origen === "archivo") {
      let meta;
      try { meta = await ctx.dbx.metadatos(data.dropboxId); }
      catch (e) {
        if (e.codigo === "not-found") throw noExiste("El archivo ya no está en Dropbox, no se puede restaurar.");
        throw e;
      }
      if (C.enPapelera(meta.path_lower)) {
        const destino = String(data.ruta || "");
        if (!destino || C.enPapelera(destino) || !C.coleccionDeRuta(destino)) throw malPedido("No sé dónde estaba este archivo. Muévelo a mano en Dropbox.");
        await ctx.dbx.crearCarpeta(destino.slice(0, destino.lastIndexOf("/")));
        const fin = await ctx.dbx.mover(meta.path_lower, destino);
        cambios.ruta = fin.path_lower;
        cambios.nombreArchivo = fin.name;
      } else if (!C.coleccionDeRuta(meta.path_lower)) {
        throw malPedido("Ese archivo no es de La Academia.");
      } else { cambios.ruta = meta.path_lower; cambios.nombreArchivo = meta.name; }
    }
    await ref.update(cambios);
    return { ok: true };
  },

  /** Borrado definitivo: solo Carlos y con PIN. Queda anotado en academiaAuditoria. */
  async papeleraBorrar(ctx, d, usuario) {
    if (usuario !== "Carlos") throw new ErrorAcademia("permission-denied", "Solo Carlos puede borrar definitivamente.");
    if (!IDS_CLIP.test(String(d.id || ""))) throw malPedido("Falta el clip.");
    await verificarPin(ctx, d.pin);
    const { ref, data } = await cargarDoc(ctx, d.id);
    if (!data.eliminado) throw malPedido("Ese clip no está en la papelera.");
    if (data.origen === "archivo") {
      let meta = null;
      try { meta = await ctx.dbx.metadatos(data.dropboxId); }
      catch (e) { if (e.codigo !== "not-found") throw e; }
      if (meta) {
        // Nunca se borra un archivo que no esté dentro de _papelera (p. ej. si alguien lo restauró a mano).
        if (!C.enPapelera(meta.path_lower)) throw malPedido("Ese archivo ya no está en la papelera de Dropbox: no lo toco.");
        await ctx.dbx.eliminar(meta.path_lower);
      }
    }
    const com = await ref.collection("comentarios").get();
    for (const x of com.docs) await ref.collection("comentarios").doc(x.id).delete();
    await ref.delete();
    await ctx.db.collection(COL_AUDITORIA).add({
      accion: "borrado-definitivo", id: d.id, origen: data.origen, descripcion: data.descripcion || "",
      nombreArchivo: data.nombreArchivo || "", eliminadoPor: data.eliminadoPor || "", por: usuario, en: ctx.ahora().toISOString(),
    });
    return { ok: true };
  },

  async comentarios(ctx, d) {
    const { ref } = await cargarDoc(ctx, d.id);
    const s = await ref.collection("comentarios").get();
    const lista = s.docs.map((x) => ({ ...x.data(), id: x.id }));
    lista.sort((a, b) => {
      if (a.t == null && b.t == null) return String(a.ts).localeCompare(String(b.ts));
      if (a.t == null) return 1;
      if (b.t == null) return -1;
      return a.t - b.t || String(a.ts).localeCompare(String(b.ts));
    });
    return { comentarios: lista };
  },

  async comentar(ctx, d, usuario) {
    const { ref } = await cargarDoc(ctx, d.id);
    const cuerpo = texto(d.texto, 1000);
    if (!cuerpo) throw malPedido("El comentario está vacío.");
    let t = null;
    if (d.t != null) {
      t = Number(d.t);
      if (!Number.isFinite(t) || t < 0 || t > 36000) throw malPedido("Segundo no válido.");
      t = Math.round(t * 10) / 10;
    }
    const nuevo = { t, autor: usuario, texto: cuerpo, ts: ctx.ahora().toISOString() };
    const r = await ref.collection("comentarios").add(nuevo);
    const total = await recalcularComentarios(ref);
    return { comentario: { ...nuevo, id: r.id }, nComentarios: total };
  },

  async borrarComentario(ctx, d, usuario) {
    const { ref } = await cargarDoc(ctx, d.id);
    const cref = ref.collection("comentarios").doc(String(d.cid || ""));
    const s = await cref.get();
    if (!s.exists) throw noExiste("Ese comentario ya no existe.");
    if (s.data().autor !== usuario) throw new ErrorAcademia("permission-denied", "Solo quien lo escribió puede borrarlo.");
    await cref.delete();
    const total = await recalcularComentarios(ref);
    return { nComentarios: total };
  },

  async etiquetaRenombrar(ctx, d) {
    const de = C.normalizarEtiqueta(d.de);
    const a = C.normalizarEtiqueta(d.a);
    if (!de || !a) throw malPedido("Etiqueta no válida.");
    if (de === a) return { cambiados: 0 };
    const s = await ctx.db.collection(COL_CLIPS).where("tags", "array-contains", de).get();
    let n = 0;
    for (const x of s.docs) {
      const tags = [...new Set((x.data().tags || []).map((t) => (t === de ? a : t)))];
      await ctx.db.collection(COL_CLIPS).doc(x.id).update({ tags });
      n++;
    }
    return { cambiados: n };
  },

  async etiquetaBorrar(ctx, d) {
    const t = C.normalizarEtiqueta(d.t);
    if (!t) throw malPedido("Etiqueta no válida.");
    const s = await ctx.db.collection(COL_CLIPS).where("tags", "array-contains", t).get();
    let n = 0;
    for (const x of s.docs) {
      await ctx.db.collection(COL_CLIPS).doc(x.id).update({ tags: (x.data().tags || []).filter((y) => y !== t) });
      n++;
    }
    return { cambiados: n };
  },

  async listaGuardar(ctx, d, usuario) {
    const nombre = texto(d.nombre, 60);
    if (!nombre) throw malPedido("Ponle nombre a la lista.");
    const clips = [...new Set((Array.isArray(d.clips) ? d.clips : []).map((x) => String(x).slice(0, 80)))].slice(0, 200);
    if (d.id) {
      const ref = ctx.db.collection(COL_LISTAS).doc(String(d.id));
      const s = await ref.get();
      if (!s.exists) throw noExiste("Esa lista ya no existe.");
      await ref.update({ nombre, clips, editadaPor: usuario, editadaEn: ctx.ahora().toISOString() });
      return { lista: { ...s.data(), id: d.id, nombre, clips } };
    }
    const nueva = { nombre, clips, creadaPor: usuario, creadaEn: ctx.ahora().toISOString() };
    const r = await ctx.db.collection(COL_LISTAS).add(nueva);
    return { lista: { ...nueva, id: r.id } };
  },

  async listaBorrar(ctx, d) {
    const ref = ctx.db.collection(COL_LISTAS).doc(String(d.id || ""));
    if (!(await ref.get()).exists) throw noExiste("Esa lista ya no existe.");
    await ref.delete();
    return { ok: true };
  },
};

async function manejar(ctx, d) {
  const f = ACCIONES[d && d.accion];
  if (!f) throw malPedido("Acción desconocida.");
  const usuario = String((d && d.usuario) || "");
  if (!ACCIONES_PUBLICAS.has(d.accion) && !C.USUARIOS.includes(usuario)) throw malPedido("Elige tu nombre (Carlos, Bruno o Pedro).");
  return f(ctx, d, usuario);
}

/* ═════════════ oEmbed (solo metadatos públicos: título y autor) ═════════════ */
async function oembedReal(info) {
  const u = encodeURIComponent(info.url);
  const ep = {
    youtube: "https://www.youtube.com/oembed?format=json&url=" + u,
    x: "https://publish.twitter.com/oembed?omit_script=1&url=" + u,
    tiktok: "https://www.tiktok.com/oembed?url=" + u,
  }[info.plataforma];
  if (!ep) return {};
  const r = await fetch(ep, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) return {};
  const j = await r.json();
  return { titulo: info.plataforma === "x" ? "" : texto(j.title, 120), autor: texto(j.author_name, 80) };
}

/* ═════════════ Control de acceso ═════════════ */
const ORIGENES = () => (process.env.CHAT_ORIGENES || "https://ruedagomez.github.io").split(",").map((x) => x.trim());
function origenPermitido(req) {
  const o = req && req.rawRequest && req.rawRequest.headers && req.rawRequest.headers.origin;
  return !!o && ORIGENES().includes(o);
}

exports.academia = onCall(
  { region: "europe-west1", timeoutSeconds: 120, memory: "512MiB", cors: true, secrets: [DROPBOX_REFRESH_TOKEN, ACADEMIA_PIN_CARLOS] },
  async (req) => {
    if (!origenPermitido(req)) throw new HttpsError("permission-denied", "Origen no permitido");
    const d = req.data || {};
    const db = admin.firestore();

    const ctx = {
      db,
      dbx: crearDropbox({ refreshToken: DROPBOX_REFRESH_TOKEN.value() }),
      pinCarlos: ACADEMIA_PIN_CARLOS.value(),
      ahora: () => new Date(),
      oembed: oembedReal,
    };
    try {
      return await manejar(ctx, d);
    } catch (e) {
      if (e instanceof ErrorAcademia) throw new HttpsError(e.codigo, e.message);
      console.error("[academia]", d.accion, e);
      throw new HttpsError("internal", "Algo ha fallado en el servidor.");
    }
  }
);

exports._test = { manejar, crearDropbox, sanearFicha, ErrorAcademia, origenPermitido, ACCIONES };
