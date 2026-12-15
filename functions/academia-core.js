/**
 * La Academia · núcleo compartido (academia-core.js)
 * ==================================================
 * Lógica pura, sin red ni Firebase: categorías, convención de nombres,
 * carpetas de Dropbox y reconocimiento de enlaces. La usan los DOS lados:
 *   - el navegador (laacademia.html la carga con <script src="academia-core.js">)
 *   - la Cloud Function (functions/academia.js la carga con require)
 * Por eso existen dos copias IDÉNTICAS de este archivo (una junto a
 * laacademia.html y otra en functions/). Si cambias una, copia la otra.
 *
 * Convención de nombre:  AAAAMMDD_MOM_protagonista_descripcion.ext
 *   p. ej.  20261215_sal_rcp_progresion-lateral-derecho.mp4
 * El nombre SIEMPRE lo genera el código a partir de la ficha; nadie lo escribe.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.AcademiaCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ── Dropbox ── */
  const ROOT = "/RacingLab/2026-2027/Analisis/Modelo de Juego";
  const PAPELERA = ROOT + "/_papelera";
  const EXT_VIDEO = ["mp4", "mov", "m4v", "webm"];
  const MAX_SUBIDA = 150 * 1024 * 1024; // límite de una subida con enlace temporal de Dropbox

  /* ── Categorías (el orden es el de los filtros) ── */
  const COLECCIONES = [
    { id: "video", etiqueta: "Cortes vídeo",    carpeta: "Cortes video",    conMomento: true },
    { id: "comp",  etiqueta: "Comportamientos", carpeta: "Comportamientos", conMomento: true },
    { id: "abp",   etiqueta: "ABP",             carpeta: "ABP",             conMomento: false },
  ];
  const MOMENTOS = [
    { id: "SAL", etiqueta: "Salida de balón",      grupo: "ataque" },
    { id: "PSR", etiqueta: "Presión salida rival", grupo: "defensa" },
    { id: "AOR", etiqueta: "Ataque organizado",    grupo: "ataque" },
    { id: "DOR", etiqueta: "Defensa organizada",   grupo: "defensa" },
    { id: "TDF", etiqueta: "Transición defensiva", grupo: "defensa" },
    { id: "TOF", etiqueta: "Transición ofensiva",  grupo: "ataque" },
    { id: "PTP", etiqueta: "PTP",                  grupo: "ptp" },
  ];
  const ABP_TIPOS = [
    { id: "corner",        etiqueta: "Córner" },
    { id: "falta-lateral", etiqueta: "Falta lateral" },
    { id: "falta-frontal", etiqueta: "Falta frontal" },
    { id: "saque-banda",   etiqueta: "Saque de banda" },
    { id: "penalti",       etiqueta: "Penalti" },
  ];
  const PROTAGONISTAS = [
    { id: "rcp",   etiqueta: "RCP" },
    { id: "rival", etiqueta: "Rival" },
    { id: "otro",  etiqueta: "Otro" },
  ];
  const VALORACIONES = [
    { id: "imitar",   etiqueta: "A imitar" },
    { id: "corregir", etiqueta: "A corregir" },
  ];
  const USUARIOS = ["Carlos", "Bruno", "Pedro"];

  const porId = (lista, id) => lista.find((x) => x.id === id) || null;
  const coleccion = (id) => porId(COLECCIONES, id);
  const momento = (id) => porId(MOMENTOS, id);

  /* ── Utilidades de texto ── */
  function slug(s) {
    return String(s == null ? "" : s)
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }
  function recortarSlug(s, max) {
    if (s.length <= max) return s;
    const corte = s.slice(0, max);
    const i = corte.lastIndexOf("-");
    return (i > 20 ? corte.slice(0, i) : corte).replace(/-+$/g, "");
  }
  function normalizarEtiqueta(t) { return slug(t).slice(0, 30); }
  function humanizar(slugTexto) {
    const t = String(slugTexto || "").replace(/-+/g, " ").trim();
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
  }
  function extension(nombre) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(nombre || ""));
    return m ? m[1].toLowerCase() : "";
  }
  const esVideo = (nombre) => EXT_VIDEO.includes(extension(nombre));

  /* ── Fechas ── */
  function hoyISO(fecha) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(fecha || new Date());
  }
  const compacta = (iso) => String(iso).slice(0, 10).replace(/-/g, "");
  function formatearTiempo(seg) {
    const s = Math.max(0, Math.floor(Number(seg) || 0));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  /* ── Ficha ── */
  function validarFicha(f) {
    const e = [];
    const col = coleccion(f && f.coleccion);
    if (!col) { e.push("Elige una colección."); return e; }
    if (col.conMomento) { if (!momento(f.momento)) e.push("Elige el momento."); }
    else if (!porId(ABP_TIPOS, f.abpTipo)) e.push("Elige el tipo de ABP.");
    if (!porId(PROTAGONISTAS, f.protagonista)) e.push("Elige el protagonista.");
    if (f.valoracion && !porId(VALORACIONES, f.valoracion)) e.push("Valoración no válida.");
    if (!slug(f.descripcion)) e.push("Escribe una descripción.");
    return e;
  }

  function codigoDe(f) { return f.coleccion === "abp" ? "abp" : String(f.momento || "").toLowerCase(); }

  /** Nombre de archivo a partir de la ficha. `fecha` en ISO (AAAA-MM-DD). */
  function construirNombre(f, fecha, ext) {
    const cuerpo = f.coleccion === "abp"
      ? [f.abpTipo, slug(f.descripcion)].filter(Boolean).join("-")
      : slug(f.descripcion);
    const e = String(ext || "mp4").toLowerCase().replace(/^\./, "");
    return compacta(fecha) + "_" + (codigoDe(f) || "xxx") + "_" + (f.protagonista || "otro") + "_" +
      (recortarSlug(cuerpo, 60) || "sin-descripcion") + "." + e;
  }

  /** Carpeta de Dropbox donde debe vivir el clip. */
  function carpetaDe(f) {
    const col = coleccion(f.coleccion);
    if (!col) return null;
    return col.conMomento ? ROOT + "/" + col.carpeta + "/" + f.momento : ROOT + "/" + col.carpeta;
  }

  /** Colección a la que pertenece una ruta de Dropbox (por la primera carpeta bajo ROOT). */
  function coleccionDeRuta(rutaLower) {
    const base = ROOT.toLowerCase() + "/";
    const r = String(rutaLower || "").toLowerCase();
    if (!r.startsWith(base)) return null;
    const primera = r.slice(base.length).split("/")[0];
    const c = COLECCIONES.find((x) => x.carpeta.toLowerCase() === primera);
    return c ? c.id : null;
  }
  const enPapelera = (rutaLower) => String(rutaLower || "").toLowerCase().startsWith(PAPELERA.toLowerCase() + "/");

  /**
   * Interpreta un nombre de archivo. Si sigue la convención devuelve la ficha
   * parcial con conforme=true; si no, solo una descripción razonable.
   */
  function parsearNombre(nombre) {
    const ext = extension(nombre);
    const sinExt = String(nombre || "").replace(/\.[A-Za-z0-9]+$/, "");
    const m = /^(\d{8})_([a-z]{3})_(rcp|rival|otro)_(.+)$/i.exec(sinExt);
    if (!m) return { conforme: false, ext, descripcion: humanizar(slug(sinExt)) };
    const cod = m[2].toUpperCase();
    const fecha = m[1].slice(0, 4) + "-" + m[1].slice(4, 6) + "-" + m[1].slice(6, 8);
    const ficha = { conforme: true, ext, fecha, protagonista: m[3].toLowerCase() };
    let cuerpo = m[4].toLowerCase();
    if (cod === "ABP") {
      ficha.coleccion = "abp";
      const tipo = ABP_TIPOS.find((t) => cuerpo === t.id || cuerpo.startsWith(t.id + "-"));
      if (tipo) { ficha.abpTipo = tipo.id; cuerpo = cuerpo.slice(tipo.id.length).replace(/^-/, ""); }
    } else if (momento(cod)) {
      ficha.momento = cod;
    } else {
      return { conforme: false, ext, descripcion: humanizar(slug(sinExt)) };
    }
    ficha.descripcion = humanizar(cuerpo);
    return ficha;
  }

  /* ── Enlaces de plataformas externas ── */
  function plataformaDeUrl(url) {
    let u;
    try { u = new URL(String(url).trim()); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    const h = u.hostname.replace(/^(www\.|m\.|mobile\.)/, "").toLowerCase();
    const partes = u.pathname.split("/").filter(Boolean);
    let r = null;

    if (h === "youtu.be" || h === "youtube.com" || h === "youtube-nocookie.com" || h === "music.youtube.com") {
      let id = null;
      if (h === "youtu.be") id = partes[0];
      else if (u.searchParams.get("v")) id = u.searchParams.get("v");
      else if (["shorts", "embed", "live", "v"].includes(partes[0])) id = partes[1];
      if (id && /^[A-Za-z0-9_-]{6,20}$/.test(id)) {
        r = { plataforma: "youtube", idVideo: id, embed: "https://www.youtube-nocookie.com/embed/" + id,
              miniatura: "https://img.youtube.com/vi/" + id + "/hqdefault.jpg", seekable: true };
      }
    } else if (h === "x.com" || h === "twitter.com") {
      const i = partes.indexOf("status");
      const id = i >= 0 ? partes[i + 1] : null;
      if (id && /^\d+$/.test(id)) {
        r = { plataforma: "x", idVideo: id, embed: "https://platform.twitter.com/embed/Tweet.html?id=" + id, seekable: false };
      }
    } else if (h === "instagram.com") {
      if (["p", "reel", "reels", "tv"].includes(partes[0]) && partes[1]) {
        const tipo = partes[0] === "reels" ? "reel" : partes[0];
        r = { plataforma: "instagram", idVideo: partes[1],
              embed: "https://www.instagram.com/" + tipo + "/" + partes[1] + "/embed", seekable: false };
      }
    } else if (h === "tiktok.com" || h.endsWith(".tiktok.com")) {
      const i = partes.indexOf("video");
      const id = i >= 0 ? partes[i + 1] : null;
      r = { plataforma: "tiktok", idVideo: id && /^\d+$/.test(id) ? id : null,
            embed: id && /^\d+$/.test(id) ? "https://www.tiktok.com/embed/v2/" + id : null, seekable: false };
    } else if (h === "facebook.com" || h === "fb.watch" || h.endsWith(".facebook.com")) {
      r = { plataforma: "facebook", idVideo: null,
            embed: "https://www.facebook.com/plugins/video.php?href=" + encodeURIComponent(u.href) + "&show_text=false",
            seekable: false };
    }
    if (!r) return null;
    r.url = u.href;
    // Clave canónica para detectar duplicados aunque cambien parámetros (?t=, ?si=, ?igsh=...)
    const v = u.searchParams.get("v");
    r.clave = r.plataforma + ":" + (r.idVideo || (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + (v ? "?v=" + v : "")));
    return r;
  }
  const NOMBRE_PLATAFORMA = { youtube: "YouTube", x: "X", instagram: "Instagram", tiktok: "TikTok", facebook: "Facebook" };

  /** id de documento de Firestore a partir del id de Dropbox ("id:AbC" → "id_AbC"). */
  const docIdDeDropbox = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, "_");

  return {
    ROOT, PAPELERA, EXT_VIDEO, MAX_SUBIDA,
    COLECCIONES, MOMENTOS, ABP_TIPOS, PROTAGONISTAS, VALORACIONES, USUARIOS,
    coleccion, momento, slug, normalizarEtiqueta, humanizar, extension, esVideo,
    hoyISO, compacta, formatearTiempo, validarFicha, construirNombre, carpetaDe,
    coleccionDeRuta, enPapelera, parsearNombre, plataformaDeUrl, NOMBRE_PLATAFORMA, docIdDeDropbox,
  };
});
