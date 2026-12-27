const { app, BrowserWindow, webContents } = require("electron");
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const CONFIG = path.join(ROOT, "runtime-config.json");
const LOG = path.join(ROOT, "runtime-loader.log");
const MAX_BYTES = 5 * 1024 * 1024;
const LOADER_VERSION = "1.11.0";

function log(message) {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {}
}

try {
  if (fs.existsSync(LOG) && fs.statSync(LOG).size > 384 * 1024) {
    fs.writeFileSync(LOG, "", "utf8");
  }
} catch {}

function mimeFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".wav") return "audio/wav";
  if (ext === ".ogg") return "audio/ogg";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".aac") return "audio/aac";
  if (ext === ".webm") return "audio/webm";
  if (ext === ".flac") return "audio/flac";
  return "audio/mpeg";
}

function readPayload() {
  const payload = { sounds: {}, needles: {}, streamBoost: 100, streamProtect: true };

  try {
    if (!fs.existsSync(CONFIG)) {
      log("config absent");
      return payload;
    }

    const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));

    // V1.5.0 : boost du volume des streams (expérimental, 100 = désactivé).
    payload.streamProtect = cfg.streamProtect !== false;      // protection des oreilles, active par défaut
    const boostRaw = Number(cfg.streamBoost);
    payload.streamBoost = Number.isFinite(boostRaw) ? Math.max(100, Math.min(1000, Math.round(boostRaw))) : 100;

    for (const target of Array.isArray(cfg.targets) ? cfg.targets : []) {
      const id = String(target?.id || "");

      if (!id) {
        log("skip target: id absent");
        continue;
      }

      if (!target.file) {
        log(`skip target=${id}: file absent dans config`);
        continue;
      }

      if (!Array.isArray(target.needles) || target.needles.length === 0) {
        log(`skip target=${id}: needles absents`);
        continue;
      }

      const file = path.resolve(ROOT, target.file);

      if (!file.startsWith(ROOT)) {
        log(`skip target=${id}: chemin hors ViiCord`);
        continue;
      }

      if (!fs.existsSync(file)) {
        log(`skip target=${id}: fichier audio absent path=${file}`);
        continue;
      }

      const st = fs.statSync(file);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_BYTES) {
        log(`skip target=${id}: taille audio invalide bytes=${st.size}`);
        continue;
      }

      const volumeRaw = Number(target.volume);
      const volume = Number.isFinite(volumeRaw)
        ? Math.max(0, Math.min(100, volumeRaw))
        : 100;

      const bytes = fs.readFileSync(file);

      payload.sounds[id] = {
        target: id,
        mime: mimeFor(file),
        b64: bytes.toString("base64"),
        sha256: String(target.sha256 || ""),
        volume: volume / 100
      };

      // V1.4.0 : « aléatoire à chaque événement ». Si la cible porte plusieurs variantes (les favoris),
      // on les charge toutes ; le renderer en tire une au hasard à chaque lecture.
      // Sans variantes, rien ne change : le son unique ci-dessus est joué comme avant.
      if (target.random === true && Array.isArray(target.variants) && target.variants.length >= 2) {
        const variants = [];
        let totalBytes = 0;

        for (const v of target.variants.slice(0, 8)) {
          try {
            const vfile = path.resolve(ROOT, String(v && v.file || ""));
            if (!vfile.startsWith(ROOT) || !fs.existsSync(vfile)) continue;

            const vst = fs.statSync(vfile);
            if (!vst.isFile() || vst.size <= 0 || vst.size > MAX_BYTES) continue;

            totalBytes += vst.size;
            if (totalBytes > 12 * 1024 * 1024) break;

            variants.push({
              mime: mimeFor(vfile),
              b64: fs.readFileSync(vfile).toString("base64"),
              sha256: String(v.sha256 || "")
            });
          } catch (variantError) {
            log(`skip variant target=${id}: ${variantError?.message || variantError}`);
          }
        }

        if (variants.length >= 2) {
          payload.sounds[id].variants = variants;
          log(`variants target=${id} count=${variants.length}`);
        }
      }

      for (const needle of target.needles) {
        if (typeof needle === "string" && needle.length > 0) {
          payload.needles[needle.toLowerCase()] = id;
        }
      }
    }

    log(
      `payload loaderVersion=${LOADER_VERSION} ` +
      `targets=${Object.keys(payload.sounds).join(",") || "<none>"} ` +
      `needles=${Object.keys(payload.needles).length}`
    );
  } catch (error) {
    log(`config error: ${error?.message || error}`);
  }

  return payload;
}

// Le curseur placé dans Discord enregistre son réglage au même endroit que ViiCord (rien d'autre n'est modifié).
function saveStreamSetting(key, value) {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
    if (cfg[key] === value) return;
    cfg[key] = value;
    const temp = CONFIG + ".boost.tmp";
    fs.writeFileSync(temp, JSON.stringify(cfg, null, 2), "utf8");
    fs.renameSync(temp, CONFIG);
  } catch (error) {
    log(`stream setting save failed: ${error?.message || error}`);
  }
}

function buildRendererCode(payload) {
  return `// V1.6.0 — Boost du volume des streams (expérimental). Isolé du reste : à 100 il ne modifie aucun volume.
  // On agit sur la connexion audio du stream (pas sur le réglage enregistré par Discord), et on ne lit
  // que des modules déjà chargés : aucun module Discord n'est exécuté par ViiCord.
  (() => {
    try {
      globalThis.__VIICORD_STREAM_PROTECT = ${payload.streamProtect !== false};
      const raw = Number(${JSON.stringify(payload.streamBoost)});
      globalThis.__VIICORD_STREAM_BOOST = Number.isFinite(raw) ? Math.max(100, Math.min(1000, raw)) : 100;
      // Fenêtre détachée : Discord la pilote depuis sa fenêtre principale, c'est donc elle qui y pose le bouton.
      try {
        const parent = globalThis.opener;
        if (parent && parent !== globalThis && parent.__VIICORD_BOOST_DOCS) {
          parent.__VIICORD_BOOST_DOCS.add(document);
          console.log("[ViiCordSafe] STREAM_POPOUT_LINKED");
          return;
        }
      } catch {}
      if (globalThis.__VIICORD_BOOST_RUNNING) return;
      globalThis.__VIICORD_BOOST_DOCS = globalThis.__VIICORD_BOOST_DOCS || new Set();
      globalThis.__VIICORD_BOOST_RUNNING = true;

      const log = message => { try { console.log("[ViiCordSafe] " + message); } catch {} };
      const factor = () => Number(globalThis.__VIICORD_STREAM_BOOST || 100) / 100;
      const protectOn = () => globalThis.__VIICORD_STREAM_PROTECT !== false;
      const isFn = (o, k) => { try { return typeof o[k] === "function"; } catch { return false; } };
      const isId = v => /^[0-9]{15,}$/.test(String(v));

      const getRequires = () => {
        const found = [];
        try {
          const chunks = globalThis.webpackChunkdiscord_app;
          if (!chunks || typeof chunks.push !== "function") return found;
          chunks.push([["viicord_boost_" + Date.now()], {}, r => { if (r && !found.includes(r)) found.push(r); }]);
          try { if (Array.isArray(chunks)) chunks.pop(); } catch {}
          const known = globalThis.__VIICORD_WEBPACK_REQUIRE;
          if (known && !found.includes(known)) found.push(known);
        } catch {}
        return found;
      };

      const findStore = requires => {
        for (const req of requires) {
          let modules = [];
          try { modules = Object.values(req.c || {}); } catch {}
          for (const mod of modules) {
            let ex = null;
            try { ex = mod && mod.exports; } catch {}
            if (!ex || (typeof ex !== "object" && typeof ex !== "function") || ex === globalThis) continue;
            const list = [ex];
            try { for (const k of Object.keys(ex)) { let v = null; try { v = ex[k]; } catch {} if (v && typeof v === "object") list.push(v); } } catch {}
            for (const o of list) {
              // Certains modules (traductions) répondent « oui » à tout : on les écarte.
              if (isFn(o, "getMediaEngine") && isFn(o, "getLocalVolume") && !isFn(o, "viicordProbe")) return o;
            }
          }
        }
        return null;
      };

      const describe = requires => {
        // Aide au dépannage : noms et tailles seulement, aucun contenu.
        let n = 0;
        for (const req of requires) {
          n++;
          let cache = {}, table = {};
          try { cache = req.c || {}; } catch {}
          try { table = req.m || {}; } catch {}
          log("BOOST_DIAG runtime=" + n + " cache=" + Object.keys(cache).length + " factories=" + Object.keys(table).length);
          let shown = 0;
          for (const id of Object.keys(table)) {
            let src = "";
            try { src = Function.prototype.toString.call(table[id]); } catch {}
            const hits = ["AUDIO_SET_LOCAL_VOLUME", "getMediaEngine(", "setLocalVolume("].filter(s => src.includes(s));
            if (!hits.length || shown >= 14) continue;
            shown++;
            let shape = "non-charge";
            try {
              if (cache[id]) {
                const ex = cache[id].exports;
                shape = Object.keys(ex || {}).slice(0, 8).map(k => {
                  let v = null; try { v = ex[k]; } catch {}
                  let names = [];
                  try { if (v && typeof v === "object") names = Object.getOwnPropertyNames(Object.getPrototypeOf(v) || {}).concat(Object.keys(v)).filter(x => /olume|ngine/.test(x)).slice(0, 6); } catch {}
                  return k + ":" + typeof v + "[" + names.join(",") + "]";
                }).join(" ") || "vide";
              }
            } catch {}
            log("BOOST_DIAG module=" + id + " has=" + hits.join("+") + " exports=" + shape.slice(0, 300));
          }
        }
        if (!n) log("BOOST_DIAG no-webpack");
      };

      let store = null;
      let lastState = "";
      const natives = new WeakMap();     // connexion -> fonction d'origine
      const bases = new WeakMap();       // connexion -> { utilisateur: volume choisi dans Discord }
      const boosted = new WeakSet();

      const connections = engine => {
        const out = [];
        const add = c => { if (c && !out.includes(c)) out.push(c); };
        try { if (isFn(engine, "eachConnection")) engine.eachConnection(add); } catch {}
        try { if (!out.length && engine.connections) for (const c of engine.connections.values()) add(c); } catch {}
        return out;
      };
      const isStream = c => { try { return String(c.context || "").toLowerCase() === "stream"; } catch { return false; } };

      // Seulement les personnes réellement présentes sur ce stream (jamais son propre compte).
      const userIds = c => {
        const ids = new Set();
        try { for (const [id, ssrc] of Object.entries(c.remoteAudioSSRCs || {})) if (isId(id) && ssrc) ids.add(id); } catch {}
        try { if (isId(c.streamUserId)) ids.add(String(c.streamUserId)); } catch {}
        try { ids.delete(String(c.userId)); } catch {}
        return [...ids];
      };

      // Protection des oreilles. Discord donne le niveau du stream AVANT son volume : on sait donc à l'avance ce que
      // le boost donnerait. Il baisse d'un coup si c'est trop fort, et remonte en douceur. Il ne descend jamais
      // sous le volume choisi dans Discord.
      const CEILING = 0.5;               // niveau de crête visé en sortie (1 = maximum numérique)
      const STEP_MS = 500;
      const states = new WeakMap();      // connexion -> { who, gain, peak, good, fails, busy }

      const stateOf = c => {
        const who = String(c.streamUserId || "");
        let st = states.get(c);
        if (!st || st.who !== who) { st = { who, gain: 1, peak: 0, good: 0, fails: 0, busy: false, limited: false }; states.set(c, st); }
        return st;
      };

      const outputGain = () => { try { const v = Number(store.getOutputVolume()); return Number.isFinite(v) && v > 0 ? v / 100 : 1; } catch { return 1; } };

      const allowedGain = (st, base) => {
        const wanted = factor();
        if (wanted <= 1 || !(base > 0)) return 1;
        let limit = Math.min(wanted, 1000 / base);      // 1000 = plafond du moteur audio de Discord
        if (!protectOn()) return Math.max(1, limit);
        if (st.peak > 0) limit = Math.min(limit, CEILING / (st.peak * (base / 100) * outputGain()));
        else if (st.fails >= 10) limit = Math.min(limit, 3);      // pas de mesure possible : on reste prudent
        return Math.max(1, limit);
      };

      const attach = c => {
        if (natives.has(c)) return true;
        if (!isFn(c, "setLocalVolume")) return false;
        const native = c.setLocalVolume;
        const memory = {};
        const wrapped = function (userId, volume, ...rest) {
          let next = volume;
          try {
            if (typeof volume === "number") {
              memory[String(userId)] = volume;
              const st = stateOf(c);
              if (userIds(c).includes(String(userId))) next = volume * Math.min(st.gain, allowedGain(st, volume));
            }
          } catch {}
          return native.call(this, userId, next, ...rest);
        };
        try { c.setLocalVolume = wrapped; } catch {}
        if (c.setLocalVolume !== wrapped) return false;
        natives.set(c, native);
        bases.set(c, memory);
        return true;
      };

      const baseOf = (c, id) => {
        let base = null;
        try { base = store.getLocalVolume(id, "stream"); } catch {}
        if (typeof base !== "number") base = bases.get(c)[id];
        return typeof base === "number" ? base : null;
      };

      // Niveau de crête reçu (0 à 1), ou null si Discord ne le donne pas.
      const readLevel = async c => {
        if (!isFn(c, "getStats")) return null;
        const stats = await c.getStats();
        const inbound = stats && stats.rtp && stats.rtp.inbound || {};
        let level = null;
        for (const id of userIds(c)) for (const row of inbound[id] || []) {
          const v = row && row.type === "audio" ? Number(row.audioLevel) : NaN;
          if (Number.isFinite(v)) level = Math.max(level || 0, v);
        }
        return level;
      };

      let reports = 0;
      const step = async c => {
        const st = stateOf(c);
        if (st.busy) return;
        st.busy = true;
        try {
          const ids = userIds(c);
          if (factor() <= 1) {
            if (boosted.has(c)) {
              for (const id of ids) { const base = baseOf(c, id); if (base !== null) natives.get(c).call(c, id, base); }
              boosted.delete(c);
              st.gain = 1;
              log("STREAM_BOOST_OFF");
            }
            return;
          }

          let level = null;
          try { level = await readLevel(c); } catch {}
          if (level === null) st.fails++;
          else {
            st.fails = 0;
            st.peak = Math.max(level, st.peak * 0.985);      // crête mémorisée : divisée par deux en 23 s environ
            if (level > 0.0005) st.good++;
          }

          const list = ids.map(id => [id, baseOf(c, id)]).filter(x => x[1] !== null);
          if (!list.length) return;
          const loudest = Math.max(...list.map(x => x[1]));
          const target = allowedGain(st, loudest);

          if (target < st.gain) st.gain = target;                                  // trop fort : tout de suite
          else if (st.good >= 4 || st.fails >= 10) st.gain = Math.min(target, st.gain * 1.25);   // sinon en douceur

          for (const [id, base] of list) natives.get(c).call(c, id, Math.max(base, Math.min(1000, base * st.gain)));
          boosted.add(c);

          st.count = (st.count || 0) + 1;
          const limited = protectOn() && st.peak > 0 && target < Math.min(factor(), 1000 / loudest) * 0.98;
          if (reports < 80 && (limited !== st.limited || st.count % 40 === 12)) {
            reports++;
            log("STREAM_LEVEL n=" + reports + " wanted=" + factor() + " gain=" + st.gain.toFixed(2) + " protect=" + (protectOn() ? "on" : "off") + " limited=" + limited +
              " base=" + Math.round(loudest) + " output=" + Math.round(outputGain() * 100) + " peak=" + st.peak.toFixed(3) + " fails=" + st.fails);
          }
          st.limited = limited;
        } catch (error) {
          if (reports < 80) { reports++; log("STREAM_BOOST_ERROR " + error); }
        } finally { st.busy = false; }
      };

      // ---- Bouton « Boost » dans la barre du stream, à gauche du haut-parleur de Discord ----
      // Le haut-parleur est reconnu par ses propriétés (stream + utilisateur), pas par ses classes CSS qui changent souvent.
      const isStreamVolume = el => {
        try {
          const key = Object.keys(el).find(k => k.startsWith("__reactFiber$"));
          let node = key ? el[key] : null;
          for (let i = 0; node && i < 24; i++, node = node.return) {
            const props = node.memoizedProps;
            if (props && typeof props === "object" && "sliderClassName" in props && "userId" in props) return props.context === "stream";
          }
        } catch {}
        return false;
      };

      const makeIn = doc => (tag, style, text) => {
        const el = doc.createElement(tag);
        Object.assign(el.style, style || {});
        if (text) el.textContent = text;
        return el;
      };

      const commit = value => {
        globalThis.__VIICORD_STREAM_BOOST = Math.max(100, Math.min(1000, Math.round(Number(value) || 100)));
        log("STREAM_BOOST_SET value=" + globalThis.__VIICORD_STREAM_BOOST);      // enregistré par le module principal
      };

      const buildUi = (reference, doc) => {
        const make = makeIn(doc);
        const GOLD = "#e6bd55";
        const root = make("div", { position: "relative", display: "flex", alignItems: "center" });
        root.className = reference.className;
        root.setAttribute("data-viicord", "boost");

        const button = make("button", { display: "flex", alignItems: "center", gap: "5px", height: "24px", padding: "0 2px", margin: "0",
          border: "0", background: "transparent", cursor: "pointer", color: "#b5bac1", font: "600 12px sans-serif", lineHeight: "24px" });
        button.type = "button";
        button.setAttribute("aria-label", "Boost du volume du stream (ViiCord)");
        button.title = "Boost du volume du stream (ViiCord)";

        const NS = "http://www.w3.org/2000/svg";
        const svg = doc.createElementNS(NS, "svg");
        svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "22"); svg.setAttribute("height", "22");
        [[3, 10, 4], [7.5, 7, 10], [12, 3, 18], [16.5, 7, 10], [21, 10, 4]].forEach(b => {
          const r = doc.createElementNS(NS, "rect");
          r.setAttribute("x", String(b[0] - 1.25)); r.setAttribute("y", String(b[1])); r.setAttribute("width", "2.5");
          r.setAttribute("height", String(b[2])); r.setAttribute("rx", "1.25"); r.setAttribute("fill", "currentColor");
          svg.appendChild(r);
        });
        const badge = make("span", { whiteSpace: "nowrap" });
        button.append(svg, badge);

        const panel = make("div", { position: "absolute", right: "0", bottom: "34px", width: "236px", boxSizing: "border-box", padding: "12px 14px",
          borderRadius: "10px", background: "#111214", border: "1px solid rgba(230,189,85,.45)", boxShadow: "0 8px 24px rgba(0,0,0,.55)",
          color: "#dbdee1", font: "500 12px sans-serif", lineHeight: "16px", display: "none", zIndex: "1000", cursor: "default", textAlign: "left" });
        const head = make("div", { display: "flex", justifyContent: "space-between", marginBottom: "8px", fontWeight: "700" });
        const value = make("span", { color: GOLD });
        head.append(make("span", {}, "Boost du stream"), value);
        const slider = make("input", { width: "100%", margin: "0", accentColor: GOLD, cursor: "pointer", display: "block" });
        slider.type = "range"; slider.min = "100"; slider.max = "1000"; slider.step = "25";
        slider.setAttribute("aria-label", "Boost du volume du stream");
        const note = make("div", { marginTop: "8px", color: "#949ba4", fontSize: "11px", minHeight: "16px" });
        const off = make("button", { marginTop: "8px", width: "100%", height: "28px", border: "0", borderRadius: "6px", background: "#2b2d31",
          color: "#dbdee1", font: "600 12px sans-serif", cursor: "pointer", textAlign: "center" }, "Désactiver");
        off.type = "button";
        const guard = make("label", { display: "flex", alignItems: "center", gap: "7px", marginTop: "8px", cursor: "pointer" });
        const box = make("input", { margin: "0", width: "15px", height: "15px", accentColor: GOLD, cursor: "pointer" });
        box.type = "checkbox";
        guard.append(box, make("span", {}, "Protection des oreilles"));
        box.addEventListener("change", () => {
          globalThis.__VIICORD_STREAM_PROTECT = box.checked;
          log("STREAM_PROTECT_SET value=" + (box.checked ? 1 : 0));      // enregistré par le module principal
          refresh();
        });
        panel.append(head, slider, note, guard, off);
        root.append(button, panel);

        const refresh = () => {
          const v = Math.round(factor() * 100), on = v > 100;
          badge.textContent = on ? "x" + (v / 100).toString().replace(".", ",") : "";
          badge.style.display = on ? "" : "none";
          button.style.color = on ? GOLD : "#b5bac1";
          value.textContent = on ? v + " %" : "Désactivé";
          if (doc.activeElement !== slider || panel.style.display === "none") slider.value = String(v);
          box.checked = protectOn();
          note.textContent = !on ? "Les voix ne sont pas modifiées." :
            root.viicordLimited ? "Stream déjà fort : boost réduit pour protéger tes oreilles." :
            protectOn() ? "Le son monte en douceur." : "Sans protection : attention aux streams déjà forts.";
        };
        const toggle = open => { panel.style.display = open ? "block" : "none"; refresh(); };

        // Discord ne doit pas réagir aux clics faits dans notre bouton (sélection du stream, plein écran…).
        for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "keydown", "keyup", "wheel", "contextmenu"])
          root.addEventListener(type, event => event.stopPropagation(), { passive: true });
        button.addEventListener("click", () => toggle(panel.style.display === "none"));
        slider.addEventListener("input", () => { globalThis.__VIICORD_STREAM_BOOST = Number(slider.value); refresh(); });
        slider.addEventListener("change", () => { commit(slider.value); refresh(); });
        slider.addEventListener("keydown", event => { if (event.key === "Escape") toggle(false); });
        off.addEventListener("click", () => { commit(100); slider.value = "100"; refresh(); });
        const outside = event => {
          if (!root.isConnected) { doc.removeEventListener("pointerdown", outside, true); return; }
          if (!root.contains(event.target)) toggle(false);
        };
        doc.addEventListener("pointerdown", outside, true);
        refresh();
        return { root, refresh };
      };

      let uiLogged = false;
      const uis = new Map();      // document -> bouton
      const syncUi = streams => {
        if (typeof document === "undefined") return;
        const limited = streams.some(c => stateOf(c).limited);
        const docs = [document, ...globalThis.__VIICORD_BOOST_DOCS];
        for (const doc of docs) {
          let ui = uis.get(doc) || null;
          let gone = false;
          try { gone = doc !== document && (!doc.defaultView || doc.defaultView.closed); } catch { gone = true; }
          if (gone) { globalThis.__VIICORD_BOOST_DOCS.delete(doc); uis.delete(doc); continue; }
          if (!streams.length) { if (ui) { ui.root.remove(); uis.delete(doc); } continue; }

          if (!ui || !ui.root.isConnected || !ui.anchor.isConnected || ui.root.nextElementSibling !== ui.anchor) {
            if (ui) { ui.root.remove(); uis.delete(doc); ui = null; }
            for (const el of doc.querySelectorAll("[role=button][aria-label], button[aria-label]")) {
              if (!el.querySelector("svg") || !isStreamVolume(el)) continue;
              const speaker = el.parentElement;
              if (!speaker || !speaker.parentElement) continue;

              // On remonte jusqu'à la rangée qui contient aussi les autres boutons (fenêtre détachée, plein écran).
              let anchor = speaker, row = false;
              for (let i = 0; i < 6 && anchor.parentElement && anchor.parentElement !== doc.body; i++) {
                const me = anchor;
                row = [...me.parentElement.children].some(x => x !== me && x.querySelector("[aria-label] svg"));
                if (row) break;
                anchor = me.parentElement;
              }
              if (!row) { anchor = speaker; speaker.parentElement.style.display = "flex"; }

              ui = buildUi(speaker, doc);
              ui.anchor = anchor;
              anchor.parentElement.insertBefore(ui.root, anchor);
              uis.set(doc, ui);
              if (!uiLogged) { uiLogged = true; log("STREAM_BUTTON_READY popout=" + (doc !== document)); }
              break;
            }
          }
          if (ui) { ui.root.viicordLimited = limited; ui.refresh(); }
        }
        if (streams.length && !uis.size) {
          if (++uiMisses === 40) {      // 20 s sans trouver la barre : on note ce qui est visible, sans aucun texte
            const seen = docs.map(d => { try {
              let fibers = 0, buttons = 0;
              for (const el of d.querySelectorAll("[aria-label]")) if (el.querySelector("svg")) { buttons++; if (Object.keys(el).some(x => x.startsWith("__reactFiber$"))) fibers++; }
              return buttons + "/" + fibers + "/" + d.querySelectorAll("video").length;
            } catch (e) { return String(e).slice(0, 60); } }).join(" ");
            log("STREAM_BUTTON_NOT_FOUND buttons/react/video=" + seen);
          }
        } else uiMisses = 0;
      };
      let uiMisses = 0;

      const tick = () => {
        const all = connections(store.getMediaEngine());
        const streams = all.filter(isStream);
        let refused = 0;
        for (const c of streams) { if (attach(c)) step(c); else refused++; }
        try { syncUi(streams); } catch (error) { if (!uiLogged) { uiLogged = true; log("STREAM_BUTTON_ERROR " + error); } }
        const state = "connections=" + all.length + " streams=" + streams.length + " refused=" + refused + " factor=" + factor();
        if (state !== lastState) { lastState = state; log("STREAM_BOOST_STATE " + state); }
      };

      let tries = 0, runs = 0;
      const timer = setInterval(() => {
        try {
          if (!store) {
            if (runs++ % 6) return;
            tries++;
            const requires = getRequires();
            store = findStore(requires);
            if (store) log("STREAM_BOOST_READY tries=" + tries);
            else {
              if (tries === 8 && globalThis.webpackChunkdiscord_app) describe(requires);
              if (tries >= 40 || (tries >= 10 && !globalThis.webpackChunkdiscord_app)) { clearInterval(timer); globalThis.__VIICORD_BOOST_RUNNING = false; log("STREAM_BOOST_NOT_FOUND tries=" + tries); }
              return;
            }
          }
          tick();
        } catch (error) {
          const text = "STREAM_BOOST_ERROR " + error;
          if (text !== lastState) { lastState = text; log(text); }
        }
      }, STEP_MS);
    } catch {}
  })();

  (() => {
    const incoming = ${JSON.stringify(payload)};

    globalThis.__VIICORD_SAFE_SOUNDS = incoming.sounds || {};
    globalThis.__VIICORD_SAFE_NEEDLES = incoming.needles || {};
    globalThis.__VIICORD_BLOB_CACHE = globalThis.__VIICORD_BLOB_CACHE || {};
    globalThis.__VIICORD_TRACE_SEEN = globalThis.__VIICORD_TRACE_SEEN || new Set();
    globalThis.__VIICORD_LAST_VARIANT = globalThis.__VIICORD_LAST_VARIANT || {};

    // V1.4.0 : choisit une variante au hasard (jamais deux fois la même d'affilée).
    // Retourne un son prêt à jouer ; sans variantes, retourne le son tel quel.
    globalThis.__VIICORD_PICK = sound => {
      try {
        const variants = sound && sound.variants;
        if (!Array.isArray(variants) || variants.length < 2) return sound;

        const id = String(sound.target || "");
        const last = Number(globalThis.__VIICORD_LAST_VARIANT[id]);
        let index = Math.floor(Math.random() * variants.length);
        if (index === last) {
          index = (index + 1 + Math.floor(Math.random() * (variants.length - 1))) % variants.length;
        }
        globalThis.__VIICORD_LAST_VARIANT[id] = index;

        const v = variants[index];
        return {
          target: id + "#" + index,
          mime: v.mime,
          b64: v.b64,
          sha256: v.sha256,
          volume: sound.volume
        };
      } catch {
        return sound;
      }
    };

    const trace = message => {
      try {
        const key = String(message);
        if (globalThis.__VIICORD_TRACE_SEEN.has(key)) return;
        if (globalThis.__VIICORD_TRACE_SEEN.size > 220) return;
        globalThis.__VIICORD_TRACE_SEEN.add(key);
        console.log("[ViiCordSafe] " + key);
      } catch {}
    };

    const revokeChangedBlobUrls = () => {
      try {
        for (const [id, cached] of Object.entries(globalThis.__VIICORD_BLOB_CACHE || {})) {
          const next = globalThis.__VIICORD_SAFE_SOUNDS[id];
          if (!next || !cached || cached.sha256 !== String(next.sha256 || "")) {
            try { URL.revokeObjectURL(cached.url); } catch {}
            delete globalThis.__VIICORD_BLOB_CACHE[id];
          }
        }
      } catch {}
    };

    revokeChangedBlobUrls();

    // ---------------------------------------------------------------
    // Discord internal message layer (V1.3.7)
    // ---------------------------------------------------------------
    // When Discord is unfocused (for example while a game is active),
    // message notifications can go through DesktopNotificationUtils instead
    // of the normal HTMLMediaElement path. We patch that layer directly,
    // and also patch SoundUtils.createSound as a second route.
    const viicordMakeBlobUrl = sound => {
      const id = String(sound && sound.target || "");
      const sha = String(sound && sound.sha256 || "");
      const cached = globalThis.__VIICORD_BLOB_CACHE[id];

      if (cached && cached.sha256 === sha && cached.url) return cached.url;

      const binary = atob(String(sound && sound.b64 || ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const blob = new Blob(
        [bytes],
        { type: String(sound && sound.mime || "audio/mpeg") }
      );
      const url = URL.createObjectURL(blob);
      globalThis.__VIICORD_BLOB_CACHE[id] = { sha256: sha, url: url };
      return url;
    };

    const viicordMessageTypeToTarget = value => {
      const type = String(value || "").toLowerCase();
      const clean = type
        .replace(/^.*[\/]/, "")
        .replace(/\.(?:mp3|wav|ogg|m4a)$/i, "");

      // Current Discord semantics:
      // message1 = normal message notifications
      // message3 = current-channel message notification
      // message2 = Friend Started Playing (intentionally NOT mapped here)
      if (
        clean === "message1" ||
        clean === "message3" ||
        /(?:^|_)message1$/.test(clean) ||
        /(?:^|_)message3$/.test(clean)
      ) {
        return "message1";
      }

      const logicalTargets = [
        "user_join",
        "user_leave",
        "mute",
        "unmute",
        "deafen",
        "undeafen",
        "reconnect",
        "disconnect",
        "call_ringing",
        "call_calling"
      ];

      for (const targetId of logicalTargets) {
        if (
          clean === targetId ||
          clean.endsWith("_" + targetId)
        ) {
          return targetId;
        }
      }

      return null;
    };

    const viicordPlayDirect = (targetId, reason, loop, listenerDuration) => {
      const sound = globalThis.__VIICORD_SAFE_SOUNDS[targetId];
      if (!sound) return null;

      // DesktopNotificationUtils + SoundUtils may both see the same message.
      // Avoid playing our custom sound twice for the same notification.
      const now = Date.now();
      const last = Number(globalThis.__VIICORD_MESSAGE_LAST_PLAY || 0);
      if (targetId === "message1" && now - last < 180) {
        trace("MESSAGE_DEDUPE reason=" + String(reason || ""));
        return Promise.resolve(true);
      }
      if (targetId === "message1") globalThis.__VIICORD_MESSAGE_LAST_PLAY = now;

      try {
        const url = viicordMakeBlobUrl(globalThis.__VIICORD_PICK(sound));
        const audio = new Audio();
        audio.src = url;
        audio.volume = Math.max(0, Math.min(1, Number(sound.volume)));
        audio.loop = Boolean(loop);

        globalThis.__VIICORD_DIRECT_AUDIOS =
          globalThis.__VIICORD_DIRECT_AUDIOS || new Set();
        globalThis.__VIICORD_DIRECT_AUDIOS.add(audio);

        const cleanup = () => {
          try { globalThis.__VIICORD_DIRECT_AUDIOS.delete(audio); } catch {}
        };

        audio.addEventListener("ended", cleanup, { once: true });
        audio.addEventListener("error", cleanup, { once: true });

        trace(
          "DIRECT_CUSTOM target=" + targetId +
          " reason=" + String(reason || "") +
          " volume=" + Math.round(Number(sound.volume) * 100)
        );

        const playResult = audio.play();

        if (listenerDuration !== undefined && listenerDuration !== null) {
          return new Promise((resolve, reject) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              resolve(true);
            };

            audio.addEventListener("ended", finish, { once: true });
            audio.addEventListener("error", () => {
              if (done) return;
              done = true;
              reject(new Error("ViiCord custom message audio failed"));
            }, { once: true });

            const ms = Number(listenerDuration);
            if (Number.isFinite(ms) && ms >= 0) {
              setTimeout(finish, ms);
            }

            if (playResult && typeof playResult.catch === "function") {
              playResult.catch(error => {
                if (done) return;
                done = true;
                reject(error);
              });
            }
          });
        }

        if (playResult && typeof playResult.catch === "function") {
          playResult.catch(error => {
            trace("DIRECT_CUSTOM_ERROR target=" + targetId + " error=" + String(error));
          });
        }

        return playResult || true;
      } catch (error) {
        trace("DIRECT_CUSTOM_ERROR target=" + targetId + " error=" + String(error));
        return null;
      }
    };

    const viicordGetWebpackRequire = () => {
      try {
        if (globalThis.__VIICORD_WEBPACK_REQUIRE) {
          return globalThis.__VIICORD_WEBPACK_REQUIRE;
        }

        const chunks = globalThis.webpackChunkdiscord_app;
        if (!chunks || typeof chunks.push !== "function") return null;

        let webpackRequire = null;
        const chunkId = "viicord_" + Date.now() + "_" + Math.random();

        chunks.push([
          [chunkId],
          {},
          requireFn => {
            webpackRequire = requireFn;
          }
        ]);

        try {
          if (Array.isArray(chunks)) chunks.pop();
        } catch {}

        if (webpackRequire) {
          globalThis.__VIICORD_WEBPACK_REQUIRE = webpackRequire;

          trace(
            "WEBPACK_REQUIRE_READY cache=" +
            Boolean(webpackRequire.c) +
            " factories=" +
            Boolean(webpackRequire.m)
          );
        }

        return webpackRequire;
      } catch (error) {
        trace("WEBPACK_REQUIRE_ERROR " + String(error));
        return null;
      }
    };

    const viicordExportObjects = (exportsValue, maxDepth = 2) => {
      const values = [];
      const visited = new Set();

      const add = (value, depth) => {
        if (
          !value ||
          (typeof value !== "object" && typeof value !== "function") ||
          visited.has(value)
        ) {
          return;
        }

        visited.add(value);
        values.push(value);

        if (depth >= maxDepth) return;

        let names = [];
        try {
          names = Object.getOwnPropertyNames(value);
        } catch {}

        for (const name of names) {
          if (
            name === "caller" ||
            name === "callee" ||
            name === "arguments" ||
            name === "prototype"
          ) {
            continue;
          }

          try {
            const child = value[name];
            if (
              child &&
              (typeof child === "object" || typeof child === "function")
            ) {
              add(child, depth + 1);
            }
          } catch {}
        }
      };

      add(exportsValue, 0);
      return values;
    };

    const viicordFunctionSource = value => {
      try {
        if (typeof value !== "function") return "";
        return Function.prototype.toString.call(value);
      } catch {
        return "";
      }
    };

    const viicordFindFactoryIds = (webpackRequire, signatures, mode = "all") => {
      const result = [];
      const factories = webpackRequire && webpackRequire.m;
      if (!factories) return result;

      let entries = [];
      try { entries = Object.entries(factories); } catch {}

      for (const [moduleId, factory] of entries) {
        const source = viicordFunctionSource(factory);
        if (!source) continue;

        const matches =
          mode === "any"
            ? signatures.some(signature => source.includes(signature))
            : signatures.every(signature => source.includes(signature));

        if (matches) result.push(moduleId);
      }

      return result;
    };

    const viicordLoadModuleExports = (webpackRequire, moduleId) => {
      try {
        return webpackRequire(moduleId);
      } catch (error) {
        trace(
          "WEBPACK_MODULE_REQUIRE_ERROR id=" +
          String(moduleId) +
          " error=" +
          String(error)
        );
        return null;
      }
    };

    const viicordFindFunctionProperty = (root, sourceSignatures) => {
      for (const candidate of viicordExportObjects(root, 3)) {
        let names = [];
        try { names = Object.getOwnPropertyNames(candidate); } catch {}

        for (const name of names) {
          let value = null;
          try { value = candidate[name]; } catch { continue; }
          if (typeof value !== "function") continue;

          const source = viicordFunctionSource(value);
          if (
            source &&
            sourceSignatures.every(signature => source.includes(signature))
          ) {
            return { owner: candidate, key: name, fn: value };
          }
        }
      }

      return null;
    };

    const viicordHasProps = (value, props) => {
      if (
        !value ||
        (typeof value !== "object" && typeof value !== "function")
      ) {
        return false;
      }

      for (const prop of props) {
        try {
          if (!(prop in value)) return false;
        } catch {
          return false;
        }
      }

      return true;
    };

    const viicordFindByProps = (webpackRequire, props, depth = 3) => {
      if (!webpackRequire || !webpackRequire.c) return null;

      let modules = [];
      try { modules = Object.values(webpackRequire.c); } catch {}

      for (const moduleValue of modules) {
        if (!moduleValue) continue;

        let exportsValue = null;
        try { exportsValue = moduleValue.exports; } catch {}
        if (!exportsValue) continue;

        for (const candidate of viicordExportObjects(exportsValue, depth)) {
          if (viicordHasProps(candidate, props)) return candidate;
        }
      }

      return null;
    };

    const viicordRequireCandidatesByStrings = () => {
      // V1.3.7: intentionally disabled.
      // Calling webpackRequire(id) on a factory before Discord has naturally
      // loaded its dependencies caused startup errors such as:
      // "Cannot read properties of undefined (reading 'call')".
      return [];
    };

    const viicordFindByPropsWithFactories = (
      webpackRequire,
      props,
      factoryStrings
    ) => {
      const cached = viicordFindByProps(
        webpackRequire,
        props,
        4
      );

      if (cached) {
        return {
          value: cached,
          source: "cache"
        };
      }

      return null;
    };

    const viicordMarkPendingMessage = event => {
      try {
        if (
          !event ||
          event.type !== "MESSAGE_CREATE" ||
          !event.message ||
          !globalThis.__VIICORD_SAFE_SOUNDS ||
          !globalThis.__VIICORD_SAFE_SOUNDS.message1
        ) {
          return;
        }

        // The normal focused path is already handled by Discord's sound
        // engine / ViiCord's audio hooks. The dispatcher fallback is only
        // armed while Discord is unfocused, which is the game-mode case.
        if (document.hasFocus()) {
          globalThis.__VIICORD_PENDING_MESSAGE = null;
          return;
        }

        const message = event.message;
        const token = String(
          message.id ||
          (String(message.channel_id || "") + ":" + Date.now())
        );

        globalThis.__VIICORD_PENDING_MESSAGE = {
          token: token,
          at: Date.now(),
          handled: false
        };

        trace(
          "MESSAGE_CREATE_PENDING id=" +
          token +
          " channel=" +
          String(message.channel_id || "") +
          " focused=false"
        );

        setTimeout(() => {
          try {
            const pending =
              globalThis.__VIICORD_PENDING_MESSAGE;

            if (
              pending &&
              pending.token === token &&
              Date.now() - Number(pending.at || 0) >= 3500
            ) {
              globalThis.__VIICORD_PENDING_MESSAGE = null;
            }
          } catch {}
        }, 3600);
      } catch (error) {
        trace("MESSAGE_CREATE_PENDING_ERROR " + String(error));
      }
    };

    const viicordConsumePendingMessage = reason => {
      try {
        const pending = globalThis.__VIICORD_PENDING_MESSAGE;
        if (!pending || pending.handled) return false;

        const age = Date.now() - Number(pending.at || 0);
        if (age < 0 || age > 4000) return false;

        pending.handled = true;

        trace(
          "MESSAGE_CREATE_CONSUMED id=" +
          String(pending.token || "") +
          " reason=" +
          String(reason || "")
        );

        viicordPlayDirect(
          "message1",
          String(reason || "MESSAGE_CREATE"),
          false,
          null
        );

        return true;
      } catch (error) {
        trace("MESSAGE_CREATE_CONSUME_ERROR " + String(error));
        return false;
      }
    };

    const viicordPatchDispatcher = dispatcher => {
      try {
        if (
          !dispatcher ||
          typeof dispatcher.dispatch !== "function" ||
          !("isDispatching" in dispatcher)
        ) {
          return false;
        }

        const original = dispatcher.dispatch;

        if (original.__VIICORD_DISPATCH_WRAPPED) {
          globalThis.__VIICORD_DISPATCH_PATCHED = true;
          return true;
        }

        const wrapped = function(...args) {
          try {
            viicordMarkPendingMessage(args[0]);
          } catch {}

          return original.apply(this, args);
        };

        wrapped.__VIICORD_DISPATCH_WRAPPED = true;
        wrapped.__VIICORD_NATIVE = original;

        try {
          dispatcher.dispatch = wrapped;
        } catch {
          try {
            Object.defineProperty(
              dispatcher,
              "dispatch",
              {
                configurable: true,
                writable: true,
                value: wrapped
              }
            );
          } catch {
            return false;
          }
        }

        globalThis.__VIICORD_DISPATCH_PATCHED = true;
        trace("DISCORD_DISPATCH_PATCHED");
        return true;
      } catch (error) {
        trace("DISPATCH_PATCH_ERROR " + String(error));
        return false;
      }
    };

    const viicordPatchNotificationConstructor = () => {
      try {
        const NativeNotification =
          globalThis.__VIICORD_NATIVE_NOTIFICATION ||
          globalThis.Notification;

        if (typeof NativeNotification !== "function") {
          return false;
        }

        if (
          globalThis.Notification &&
          globalThis.Notification.__VIICORD_NOTIFICATION_WRAPPED
        ) {
          globalThis.__VIICORD_NOTIFICATION_PATCHED = true;
          return true;
        }

        globalThis.__VIICORD_NATIVE_NOTIFICATION = NativeNotification;

        const ViiCordNotification = function(title, options) {
          let nextOptions = options;

          try {
            const pending =
              globalThis.__VIICORD_PENDING_MESSAGE;
            const age = pending
              ? Date.now() - Number(pending.at || 0)
              : Number.POSITIVE_INFINITY;

            if (
              pending &&
              age >= 0 &&
              age <= 4000 &&
              globalThis.__VIICORD_SAFE_SOUNDS &&
              globalThis.__VIICORD_SAFE_SOUNDS.message1
            ) {
              nextOptions = Object.assign(
                {},
                options && typeof options === "object"
                  ? options
                  : {},
                { silent: true }
              );

              trace("WEB_NOTIFICATION_SILENCED");

              if (!pending.handled) {
                viicordConsumePendingMessage(
                  "WebNotification"
                );
              }
            }
          } catch (error) {
            trace(
              "WEB_NOTIFICATION_PATCH_ERROR " +
              String(error)
            );
          }

          return new NativeNotification(
            title,
            nextOptions
          );
        };

        try {
          Object.setPrototypeOf(
            ViiCordNotification,
            NativeNotification
          );
        } catch {}

        try {
          ViiCordNotification.prototype =
            NativeNotification.prototype;
        } catch {}

        ViiCordNotification.__VIICORD_NOTIFICATION_WRAPPED = true;
        ViiCordNotification.__VIICORD_NATIVE =
          NativeNotification;

        try {
          globalThis.Notification = ViiCordNotification;
        } catch {}

        if (globalThis.Notification !== ViiCordNotification) {
          try {
            Object.defineProperty(
              globalThis,
              "Notification",
              {
                configurable: true,
                writable: true,
                value: ViiCordNotification
              }
            );
          } catch {}
        }

        if (globalThis.Notification !== ViiCordNotification) {
          return false;
        }

        globalThis.__VIICORD_NOTIFICATION_PATCHED = true;
        trace("WEB_NOTIFICATION_PATCHED");
        return true;
      } catch (error) {
        trace(
          "WEB_NOTIFICATION_INSTALL_ERROR " +
          String(error)
        );
        return false;
      }
    };

    const viicordFindWebAudioSoundClass = webpackRequire => {
      if (!webpackRequire || !webpackRequire.c) return null;

      let modules = [];
      try {
        modules = Object.entries(webpackRequire.c);
      } catch {}

      for (const [moduleId, moduleValue] of modules) {
        let exportsValue = null;
        try { exportsValue = moduleValue && moduleValue.exports; } catch {}
        if (!exportsValue) continue;

        for (
          const candidate of viicordExportObjects(
            exportsValue,
            4
          )
        ) {
          if (typeof candidate !== "function") continue;

          let protoValue = null;
          try { protoValue = candidate.prototype; } catch {}
          if (!protoValue) continue;

          if (
            typeof protoValue.play === "function" &&
            typeof protoValue.ensureAudio === "function"
          ) {
            return {
              cls: candidate,
              moduleId: moduleId
            };
          }
        }
      }

      return null;
    };

    const viicordPatchWebAudioSound = webpackRequire => {
      try {
        if (globalThis.__VIICORD_WEBAUDIO_PATCHED) {
          return true;
        }

        const found =
          viicordFindWebAudioSoundClass(webpackRequire);

        if (!found || !found.cls) return false;

        const protoValue = found.cls.prototype;
        const patched =
          viicordPatchSoundPrototype(protoValue) ||
          Boolean(
            protoValue &&
            protoValue.__VIICORD_MESSAGE_SOUND_PATCHED
          );

        if (patched) {
          globalThis.__VIICORD_WEBAUDIO_PATCHED = true;
          trace(
            "DISCORD_WEBAUDIO_PATCHED source=cache module=" +
            String(found.moduleId)
          );
          return true;
        }
      } catch (error) {
        trace("WEBAUDIO_PATCH_ERROR " + String(error));
      }

      return false;
    };

    const viicordPatchSoundPrototype = protoValue => {
      if (!protoValue || protoValue.__VIICORD_MESSAGE_SOUND_PATCHED) return false;

      const methods = ["play", "loop", "playWithListener"];
      if (!methods.some(name => typeof protoValue[name] === "function")) {
        return false;
      }

      let patchedAny = false;

      for (const methodName of methods) {
        const original = protoValue[methodName];
        if (typeof original !== "function") continue;
        if (original.__VIICORD_WRAPPED) continue;

        const wrapped = function(...args) {
          const type = String(this && this.name || "");
          const targetId = viicordMessageTypeToTarget(type);

          if (
            targetId &&
            globalThis.__VIICORD_SAFE_SOUNDS &&
            globalThis.__VIICORD_SAFE_SOUNDS[targetId]
          ) {
            trace(
              "SOUNDUTILS_HIT type=" + type +
              " method=" + methodName +
              " target=" + targetId
            );

            if (methodName === "playWithListener") {
              return viicordPlayDirect(
                targetId,
                "SoundUtils:" + type,
                false,
                args.length ? args[0] : undefined
              );
            }

            viicordPlayDirect(
              targetId,
              "SoundUtils:" + type,
              methodName === "loop",
              null
            );
            return;
          }

          return original.apply(this, args);
        };

        wrapped.__VIICORD_WRAPPED = true;

        try {
          protoValue[methodName] = wrapped;
          patchedAny = true;
        } catch {}
      }

      if (patchedAny) {
        try { protoValue.__VIICORD_MESSAGE_SOUND_PATCHED = true; } catch {}
      }

      return patchedAny;
    };

    const viicordPatchCreateSoundOwner = (owner, key) => {
      try {
        if (!owner || !key) return false;

        const originalCreateSound = owner[key];
        if (typeof originalCreateSound !== "function") return false;

        if (originalCreateSound.__VIICORD_CREATE_SOUND_WRAPPED) {
          globalThis.__VIICORD_SOUNDUTILS_PATCHED = true;
          return true;
        }

        // Patch a created Sound instance immediately, then wrap createSound so
        // all future instances use the same patched prototype.
        let sample = null;
        try { sample = originalCreateSound.call(owner, "message1"); } catch {}
        if (!sample) {
          try { sample = originalCreateSound.call(owner, "call_calling"); } catch {}
        }

        const sampleProto =
          sample &&
          sample.constructor &&
          sample.constructor.prototype;

        if (sampleProto) {
          viicordPatchSoundPrototype(sampleProto);
        }

        const wrapped = function(...args) {
          const instance = originalCreateSound.apply(this, args);

          try {
            const protoValue =
              instance &&
              instance.constructor &&
              instance.constructor.prototype;

            if (protoValue) viicordPatchSoundPrototype(protoValue);
          } catch {}

          return instance;
        };

        wrapped.__VIICORD_CREATE_SOUND_WRAPPED = true;
        wrapped.__VIICORD_NATIVE = originalCreateSound;

        try {
          owner[key] = wrapped;
        } catch {
          return false;
        }

        globalThis.__VIICORD_SOUNDUTILS_PATCHED = true;
        trace("DISCORD_SOUNDUTILS_PATCHED key=" + String(key));
        return true;
      } catch (error) {
        trace("CREATE_SOUND_PATCH_ERROR " + String(error));
        return false;
      }
    };

    const viicordPatchPlaySoundOwner = (owner, key) => {
      try {
        if (!owner || !key) return false;

        const originalPlaySound = owner[key];
        if (typeof originalPlaySound !== "function") return false;

        if (originalPlaySound.__VIICORD_PLAY_SOUND_WRAPPED) return true;

        const wrapped = function(...args) {
          const type = args.length ? String(args[0] || "") : "";
          const targetId = viicordMessageTypeToTarget(type);

          if (
            targetId &&
            globalThis.__VIICORD_SAFE_SOUNDS &&
            globalThis.__VIICORD_SAFE_SOUNDS[targetId]
          ) {
            trace(
              "PLAYSOUND_HIT type=" + type +
              " target=" + targetId
            );

            viicordPlayDirect(
              targetId,
              "playSound:" + type,
              false,
              null
            );
            return;
          }

          return originalPlaySound.apply(this, args);
        };

        wrapped.__VIICORD_PLAY_SOUND_WRAPPED = true;
        wrapped.__VIICORD_NATIVE = originalPlaySound;

        try {
          owner[key] = wrapped;
          trace("DISCORD_PLAYSOUND_PATCHED key=" + String(key));
          return true;
        } catch {
          return false;
        }
      } catch (error) {
        trace("PLAY_SOUND_PATCH_ERROR " + String(error));
        return false;
      }
    };

    const viicordPatchSoundUtilsObject = objectValue => {
      try {
        if (!objectValue) return false;

        // Do not guess obfuscated createSound keys. V1.1.5 could mark an
        // unrelated "return new" function as SoundUtils (false positive).
        // We only patch a directly verified createSound export here.
        if (typeof objectValue.createSound !== "function") {
          return false;
        }

        if (
          viicordPatchCreateSoundOwner(
            objectValue,
            "createSound"
          )
        ) {
          if (typeof objectValue.playSound === "function") {
            viicordPatchPlaySoundOwner(
              objectValue,
              "playSound"
            );
          }
          return true;
        }
      } catch (error) {
        trace("SOUNDUTILS_PATCH_ERROR " + String(error));
      }

      return false;
    };

    const viicordPatchDesktopNotifications = objectValue => {
      try {
        if (!objectValue || typeof objectValue.showNotification !== "function") {
          return false;
        }

        const original = objectValue.showNotification;
        if (original.__VIICORD_DESKTOP_WRAPPED) {
          globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED = true;
          return true;
        }

        const wrapped = function(...args) {
          let targetId = null;
          let originalSound = null;

          try {
            for (const arg of args) {
              if (!arg || typeof arg !== "object") continue;
              if (typeof arg.sound !== "string") continue;

              const mapped = viicordMessageTypeToTarget(arg.sound);
              if (!mapped) continue;

              targetId = mapped;
              originalSound = arg.sound;

              if (
                globalThis.__VIICORD_SAFE_SOUNDS &&
                globalThis.__VIICORD_SAFE_SOUNDS[targetId]
              ) {
                // Disable Discord's own desktop notification sound, but keep
                // the visual notification itself.
                try { arg.sound = null; } catch {}
              }
              break;
            }

            if (
              targetId &&
              globalThis.__VIICORD_SAFE_SOUNDS &&
              globalThis.__VIICORD_SAFE_SOUNDS[targetId]
            ) {
              trace(
                "DESKTOP_NOTIFICATION_HIT sound=" +
                String(originalSound || "") +
                " target=" + targetId
              );

              if (
                !viicordConsumePendingMessage(
                  "DesktopNotification:" +
                  String(originalSound || "")
                )
              ) {
                viicordPlayDirect(
                  targetId,
                  "DesktopNotification:" +
                  String(originalSound || ""),
                  false,
                  null
                );
              }
            }
          } catch (error) {
            trace("DESKTOP_NOTIFICATION_ERROR " + String(error));
          }

          return original.apply(this, args);
        };

        wrapped.__VIICORD_DESKTOP_WRAPPED = true;

        try {
          objectValue.showNotification = wrapped;
        } catch {
          return false;
        }

        globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED = true;
        trace("DISCORD_DESKTOP_NOTIFICATION_PATCHED");
        return true;
      } catch (error) {
        trace("DESKTOP_PATCH_ERROR " + String(error));
        return false;
      }
    };

    const viicordPatchWebAudioExports = (
      exportsValue,
      moduleId
    ) => {
      try {
        if (globalThis.__VIICORD_WEBAUDIO_PATCHED) return true;

        for (
          const candidate of viicordExportObjects(
            exportsValue,
            4
          )
        ) {
          if (typeof candidate !== "function") continue;

          let protoValue = null;
          try { protoValue = candidate.prototype; } catch {}
          if (!protoValue) continue;

          if (
            typeof protoValue.play === "function" &&
            typeof protoValue.ensureAudio === "function"
          ) {
            const patched =
              viicordPatchSoundPrototype(protoValue) ||
              Boolean(
                protoValue.__VIICORD_MESSAGE_SOUND_PATCHED
              );

            if (patched) {
              globalThis.__VIICORD_WEBAUDIO_PATCHED = true;
              trace(
                "DISCORD_WEBAUDIO_PATCHED source=factory module=" +
                String(moduleId || "?")
              );
              return true;
            }
          }
        }
      } catch (error) {
        trace(
          "WEBAUDIO_EXPORT_PATCH_ERROR " +
          String(error)
        );
      }

      return false;
    };

    const viicordPatchDesktopExports = (
      exportsValue,
      moduleId
    ) => {
      try {
        if (
          globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED
        ) {
          return true;
        }

        for (
          const candidate of viicordExportObjects(
            exportsValue,
            4
          )
        ) {
          if (
            viicordHasProps(
              candidate,
              ["showNotification", "requestPermission"]
            )
          ) {
            if (viicordPatchDesktopNotifications(candidate)) {
              trace(
                "DISCORD_DESKTOP_PATCHED source=factory module=" +
                String(moduleId || "?")
              );
              return true;
            }
          }
        }
      } catch (error) {
        trace(
          "DESKTOP_EXPORT_PATCH_ERROR " +
          String(error)
        );
      }

      return false;
    };

    const viicordPatchSoundUtilsExports = (
      exportsValue,
      moduleId
    ) => {
      try {
        if (globalThis.__VIICORD_SOUNDUTILS_PATCHED) {
          return true;
        }

        for (
          const candidate of viicordExportObjects(
            exportsValue,
            4
          )
        ) {
          if (viicordPatchSoundUtilsObject(candidate)) {
            trace(
              "DISCORD_SOUNDUTILS_PATCHED source=factory module=" +
              String(moduleId || "?")
            );
            return true;
          }
        }
      } catch (error) {
        trace(
          "SOUNDUTILS_EXPORT_PATCH_ERROR " +
          String(error)
        );
      }

      return false;
    };

    const viicordFactoryKinds = factory => {
      const kinds = [];
      const source = viicordFunctionSource(factory);
      if (!source) return kinds;

      if (source.includes("could not play audio:")) {
        kinds.push("webaudio");
      }

      if (
        source.includes("showNotification") &&
        source.includes("requestPermission")
      ) {
        kinds.push("desktop");
      }

      if (
        source.includes(".disableSounds)") &&
        source.includes(".getSoundpack()") &&
        source.includes("Unable to find sound for pack name")
      ) {
        kinds.push("soundutils");
      }

      return kinds;
    };

    const viicordApplyPostFactoryPatch = (
      kinds,
      moduleValue,
      moduleId
    ) => {
      let exportsValue = null;
      try {
        exportsValue =
          moduleValue &&
          moduleValue.exports;
      } catch {}

      if (!exportsValue) return;

      if (kinds.includes("webaudio")) {
        viicordPatchWebAudioExports(
          exportsValue,
          moduleId
        );
      }

      if (kinds.includes("desktop")) {
        viicordPatchDesktopExports(
          exportsValue,
          moduleId
        );
      }

      if (kinds.includes("soundutils")) {
        viicordPatchSoundUtilsExports(
          exportsValue,
          moduleId
        );
      }
    };

    const viicordWrapFactory = (
      moduleId,
      factory,
      forcedKinds
    ) => {
      if (typeof factory !== "function") return factory;

      if (factory.__VIICORD_SAFE_FACTORY_WRAPPED) {
        return factory;
      }

      const kinds =
        Array.isArray(forcedKinds) && forcedKinds.length
          ? forcedKinds
          : viicordFactoryKinds(factory);

      if (!kinds.length) return factory;

      const original = factory;

      const wrapped = function(...args) {
        const result = original.apply(this, args);

        try {
          viicordApplyPostFactoryPatch(
            kinds,
            args[0],
            moduleId
          );
        } catch (error) {
          trace(
            "FACTORY_POSTPATCH_ERROR id=" +
            String(moduleId) +
            " error=" +
            String(error)
          );
        }

        return result;
      };

      try {
        for (
          const key of Object.getOwnPropertyNames(original)
        ) {
          if (
            key === "length" ||
            key === "name" ||
            key === "prototype"
          ) {
            continue;
          }

          try {
            const descriptor =
              Object.getOwnPropertyDescriptor(
                original,
                key
              );

            if (descriptor) {
              Object.defineProperty(
                wrapped,
                key,
                descriptor
              );
            }
          } catch {}
        }
      } catch {}

      wrapped.__VIICORD_SAFE_FACTORY_WRAPPED = true;
      wrapped.__VIICORD_SAFE_FACTORY_KINDS =
        kinds.join(",");

      trace(
        "FACTORY_WRAPPED id=" +
        String(moduleId) +
        " kinds=" +
        kinds.join(",")
      );

      return wrapped;
    };

    const viicordPatchLoadedModuleCache = webpackRequire => {
      if (!webpackRequire || !webpackRequire.c) return;

      let entries = [];
      try {
        entries = Object.entries(webpackRequire.c);
      } catch {}

      for (const [moduleId, moduleValue] of entries) {
        let exportsValue = null;
        try {
          exportsValue =
            moduleValue &&
            moduleValue.exports;
        } catch {}

        if (!exportsValue) continue;

        if (!globalThis.__VIICORD_WEBAUDIO_PATCHED) {
          viicordPatchWebAudioExports(
            exportsValue,
            moduleId
          );
        }

        if (
          !globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED
        ) {
          viicordPatchDesktopExports(
            exportsValue,
            moduleId
          );
        }

        if (!globalThis.__VIICORD_SOUNDUTILS_PATCHED) {
          viicordPatchSoundUtilsExports(
            exportsValue,
            moduleId
          );
        }

        if (
          globalThis.__VIICORD_WEBAUDIO_PATCHED &&
          globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED &&
          globalThis.__VIICORD_SOUNDUTILS_PATCHED
        ) {
          break;
        }
      }
    };

    const viicordInstallFactoryObservers = webpackRequire => {
      if (!webpackRequire) return;

      // Always inspect already-loaded modules. This does not execute anything.
      viicordPatchLoadedModuleCache(webpackRequire);

      // Existing but not-yet-executed factories are wrapped ONCE. Discord
      // remains responsible for deciding when they are executed.
      if (
        webpackRequire.m &&
        !globalThis.__VIICORD_FACTORY_TABLE_WRAPPED
      ) {
        let entries = [];
        try {
          entries = Object.entries(webpackRequire.m);
        } catch {}

        let matched = 0;

        for (const [moduleId, factory] of entries) {
          const wrapped =
            viicordWrapFactory(
              moduleId,
              factory
            );

          if (wrapped !== factory) {
            try {
              webpackRequire.m[moduleId] = wrapped;
              matched++;
            } catch {}
          }
        }

        globalThis.__VIICORD_FACTORY_TABLE_WRAPPED = true;

        trace(
          "FACTORY_TABLE_READY matched=" +
          String(matched) +
          " forcedRequires=0"
        );
      }
    };

    const viicordInstallDiscordSoundLayer = () => {
      const webpackRequire =
        viicordGetWebpackRequire();

      if (!webpackRequire) {
        trace(
          "DISCORD_LAYER_WAITING webpack-require-unavailable"
        );

        return {
          soundUtils: Boolean(
            globalThis.__VIICORD_SOUNDUTILS_PATCHED
          ),
          desktop: Boolean(
            globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED
          ),
          dispatcher: false,
          webAudio: Boolean(
            globalThis.__VIICORD_WEBAUDIO_PATCHED
          ),
          notification: false
        };
      }

      viicordInstallFactoryObservers(
        webpackRequire
      );

      const status = {
        soundUtils: Boolean(
          globalThis.__VIICORD_SOUNDUTILS_PATCHED
        ),
        desktop: Boolean(
          globalThis.__VIICORD_DESKTOP_NOTIFICATION_PATCHED
        ),
        dispatcher: false,
        webAudio: Boolean(
          globalThis.__VIICORD_WEBAUDIO_PATCHED
        ),
        notification: false
      };

      trace(
        "DISCORD_LAYER_STATUS lazyFactorySafe=true" +
        " soundUtils=" + status.soundUtils +
        " desktop=" + status.desktop +
        " webAudio=" + status.webAudio +
        " factoryRequires=0" +
        " factories=" + Boolean(webpackRequire.m) +
        " cache=" + Boolean(webpackRequire.c)
      );

      return status;
    };

    globalThis.__VIICORD_INSTALL_DISCORD_LAYER = viicordInstallDiscordSoundLayer;

    // Patch only factories from newly arriving chunks, before Discord registers
    // them. We do not execute those modules and we do not run a full rescan.
    try {
      const chunks =
        globalThis.webpackChunkdiscord_app;

      if (
        chunks &&
        typeof chunks.push === "function" &&
        !chunks.__VIICORD_PUSH_WRAPPED
      ) {
        const nativeChunkPush =
          chunks.push.bind(chunks);

        const wrappedChunkPush = function(...args) {
          try {
            const chunk = args[0];
            const modules =
              Array.isArray(chunk) &&
              chunk.length > 1 &&
              chunk[1] &&
              typeof chunk[1] === "object"
                ? chunk[1]
                : null;

            if (modules) {
              for (
                const [moduleId, factory]
                of Object.entries(modules)
              ) {
                const wrapped =
                  viicordWrapFactory(
                    moduleId,
                    factory
                  );

                if (wrapped !== factory) {
                  try {
                    modules[moduleId] = wrapped;
                  } catch {}
                }
              }
            }
          } catch (error) {
            trace(
              "CHUNK_FACTORY_WRAP_ERROR " +
              String(error)
            );
          }

          return nativeChunkPush(...args);
        };

        try {
          wrappedChunkPush.__VIICORD_NATIVE =
            nativeChunkPush;
        } catch {}

        chunks.push = wrappedChunkPush;
        chunks.__VIICORD_PUSH_WRAPPED = true;

        trace(
          "WEBPACK_CHUNK_OBSERVER_READY forcedRequires=0"
        );
      }
    } catch {}

    const initialDiscordLayer = viicordInstallDiscordSoundLayer();

    if (globalThis.__VIICORD_SAFE_PATCHED) {
      trace(
        "MAP_UPDATED targets=" +
        Object.keys(globalThis.__VIICORD_SAFE_SOUNDS).join(",") +
        " needles=" +
        Object.keys(globalThis.__VIICORD_SAFE_NEEDLES).length
      );
      return (
        "ViiCord map updated; soundUtils=" +
        Boolean(initialDiscordLayer && initialDiscordLayer.soundUtils) +
        "; desktopNotifications=" +
        Boolean(initialDiscordLayer && initialDiscordLayer.desktop) +
        "; dispatcher=" +
        Boolean(initialDiscordLayer && initialDiscordLayer.dispatcher) +
        "; webAudio=" +
        Boolean(initialDiscordLayer && initialDiscordLayer.webAudio) +
        "; notification=" +
        Boolean(initialDiscordLayer && initialDiscordLayer.notification)
      );
    }

    const proto = globalThis.HTMLMediaElement && globalThis.HTMLMediaElement.prototype;
    if (!proto) {
      trace("ERROR HTMLMediaElement unavailable");
      return "ViiCord: HTMLMediaElement unavailable";
    }

    const descriptor = Object.getOwnPropertyDescriptor(proto, "src");
    const nativeSetAttribute = proto.setAttribute;
    const nativePlay = proto.play;

    if (!descriptor || typeof descriptor.set !== "function" || typeof descriptor.get !== "function") {
      trace("ERROR src descriptor unavailable");
      return "ViiCord: src descriptor unavailable";
    }

    const makeBlobUrl = sound => {
      const id = String(sound.target || "");
      const sha = String(sound.sha256 || "");
      const cached = globalThis.__VIICORD_BLOB_CACHE[id];

      if (cached && cached.sha256 === sha && cached.url) {
        return cached.url;
      }

      const binary = atob(String(sound.b64 || ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const blob = new Blob([bytes], { type: String(sound.mime || "audio/mpeg") });
      const url = URL.createObjectURL(blob);

      globalThis.__VIICORD_BLOB_CACHE[id] = { sha256: sha, url };
      return url;
    };

    const findMatch = value => {
      if (typeof value !== "string") return null;
      const lower = value.toLowerCase();

      for (const [needle, targetId] of Object.entries(globalThis.__VIICORD_SAFE_NEEDLES || {})) {
        if (!lower.includes(needle)) continue;

        const sound = globalThis.__VIICORD_SAFE_SOUNDS[targetId];
        if (sound) return { needle, sound };
      }
      return null;
    };

    const looksLikeSound = value => {
      if (typeof value !== "string") return false;
      const lower = value.toLowerCase();
      return lower.includes(".mp3") || lower.includes(".wav") ||
             lower.includes(".ogg") || lower.includes("/assets/");
    };

    const clearActive = element => {
      try { delete element.__VIICORD_SAFE_ACTIVE; } catch {}
    };

    const armFallback = (element, originalSrc, customSrc, sound, needle) => {
      const previousVolume = Number.isFinite(element.volume) ? element.volume : 1;
      const token = Math.random().toString(36).slice(2);

      element.__VIICORD_SAFE_ACTIVE = {
        token,
        originalSrc,
        customSrc,
        previousVolume,
        target: String(sound.target || ""),
        needle,
        playRequested: false,
        fallingBack: false,
        customReady: false,
        customPlaying: false,
        customEnded: false
      };

      const getActive = () => {
        const active = element.__VIICORD_SAFE_ACTIVE;
        return active && active.token === token ? active : null;
      };

      const applyVolume = () => {
        try {
          const active = getActive();
          if (active && !active.fallingBack) {
            element.volume = Math.max(0, Math.min(1, Number(sound.volume)));
          }
        } catch {}
      };

      const ready = () => {
        const active = getActive();
        if (!active || active.fallingBack) return;

        if (!active.customReady) {
          active.customReady = true;
          trace(
            "CUSTOM_READY target=" + active.target +
            " needle=" + needle +
            " volume=" + Math.round(Number(sound.volume) * 100)
          );
        }
        applyVolume();
      };

      const fallback = () => {
        const active = getActive();
        if (!active || active.fallingBack) return;

        if (active.customPlaying || active.customEnded) {
          trace(
            "LATE_ERROR_IGNORED target=" + active.target +
            " needle=" + needle
          );
          try { element.removeEventListener("error", fallback); } catch {}
          return;
        }

        active.fallingBack = true;
        const shouldReplay = active.playRequested === true;

        trace(
          "FALLBACK target=" + active.target +
          " needle=" + needle +
          " replay=" + shouldReplay
        );

        try { element.volume = active.previousVolume; } catch {}

        try {
          descriptor.set.call(element, active.originalSrc);
        } catch {
          try {
            if (typeof nativeSetAttribute === "function") {
              nativeSetAttribute.call(element, "src", active.originalSrc);
            }
          } catch {}
        }

        if (shouldReplay && typeof nativePlay === "function") {
          try {
            const p = nativePlay.call(element);
            if (p && typeof p.catch === "function") p.catch(() => {});
          } catch {}
        }

        setTimeout(() => clearActive(element), 0);
      };

      const playing = () => {
        const active = getActive();
        if (!active || active.fallingBack) return;

        active.customReady = true;
        active.customPlaying = true;
        applyVolume();

        try { element.removeEventListener("error", fallback); } catch {}

        trace(
          "CUSTOM_PLAYING target=" + active.target +
          " needle=" + needle
        );
      };

      const ended = () => {
        const active = getActive();
        if (!active) return;

        active.customEnded = true;
        try { element.removeEventListener("error", fallback); } catch {}

        trace(
          "CUSTOM_ENDED target=" + active.target +
          " needle=" + needle
        );

        try { element.volume = active.previousVolume; } catch {}
        clearActive(element);
      };

      element.addEventListener("error", fallback);
      element.addEventListener("loadeddata", ready, { once: true });
      element.addEventListener("canplay", ready, { once: true });
      element.addEventListener("playing", playing, { once: true });
      element.addEventListener("ended", ended, { once: true });

      applyVolume();
    };

    const replaceForElement = (element, value) => {
      try {
        const match = findMatch(value);

        if (!match) {
          if (looksLikeSound(value)) {
            const rawMiss = String(value);
            const cleanMiss = rawMiss.split("?")[0].split("#")[0];
            const baseMiss = cleanMiss.split("/").pop() || cleanMiss;
            trace("MISS src=" + baseMiss.slice(0, 220));
          }
          return value;
        }

        let blobUrl;
        try {
          blobUrl = makeBlobUrl(globalThis.__VIICORD_PICK(match.sound));
        } catch (error) {
          trace(
            "BLOB_ERROR target=" + String(match.sound.target || "") +
            " error=" + String(error)
          );
          return value;
        }

        armFallback(element, value, blobUrl, match.sound, match.needle);

        trace(
          "HIT target=" + String(match.sound.target || "") +
          " needle=" + match.needle +
          " transport=blob" +
          " volume=" + Math.round(Number(match.sound.volume) * 100)
        );

        return blobUrl;
      } catch (error) {
        trace("replace error=" + String(error));
        return value;
      }
    };

    Object.defineProperty(proto, "src", {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(value) {
        return descriptor.set.call(this, replaceForElement(this, value));
      }
    });

    if (typeof nativeSetAttribute === "function") {
      proto.setAttribute = function(name, value) {
        if (String(name).toLowerCase() === "src") {
          value = replaceForElement(this, value);
        }
        return nativeSetAttribute.call(this, name, value);
      };
    }

    const getExistingMediaSrc = element => {
      try {
        const direct = descriptor.get.call(element);
        if (typeof direct === "string" && direct.length > 0) return direct;
      } catch {}

      try {
        const current = element.currentSrc;
        if (typeof current === "string" && current.length > 0) return current;
      } catch {}

      try {
        const attr = element.getAttribute && element.getAttribute("src");
        if (typeof attr === "string" && attr.length > 0) return attr;
      } catch {}

      try {
        const source = element.querySelector && element.querySelector("source[src]");
        if (source) {
          const src = source.src || source.getAttribute("src");
          if (typeof src === "string" && src.length > 0) return src;
        }
      } catch {}

      return "";
    };

    // V1.3.7:
    // Discord peut creer/precharger un Audio(src) AVANT que le setter src
    // d'ViiCord soit installe. Dans ce cas aucune affectation src ne repasse
    // par notre hook : seul play() arrive plus tard.
    //
    // On verifie donc aussi la source juste avant la lecture. Cela couvre les
    // elements audio deja precharges sans remplacer globalThis.Audio.
    if (typeof nativePlay === "function") {
      proto.play = function(...args) {
        try {
          let active = this.__VIICORD_SAFE_ACTIVE;

          if (!active || active.fallingBack) {
            const existingSrc = getExistingMediaSrc(this);

            if (existingSrc) {
              const match = findMatch(existingSrc);

              if (match) {
                const replacement = replaceForElement(this, existingSrc);

                if (replacement !== existingSrc) {
                  try {
                    descriptor.set.call(this, replacement);
                  } catch {
                    try {
                      if (typeof nativeSetAttribute === "function") {
                        nativeSetAttribute.call(this, "src", replacement);
                      }
                    } catch {}
                  }

                  trace(
                    "PLAYTIME_HIT target=" + String(match.sound.target || "") +
                    " needle=" + match.needle +
                    " source=preloaded"
                  );

                  active = this.__VIICORD_SAFE_ACTIVE;
                }
              }
              else if (looksLikeSound(existingSrc)) {
                const clean = String(existingSrc).split("?")[0].split("#")[0];
                const base = clean.split("/").pop() || clean;
                trace("PLAYTIME_MISS src=" + base.slice(0, 220));
              }
            }
          }

          active = this.__VIICORD_SAFE_ACTIVE;
          if (active && !active.fallingBack) {
            if (!active.playRequested) {
              active.playRequested = true;
              trace(
                "PLAY_REQUESTED target=" + active.target +
                " needle=" + active.needle
              );
            }
          }
        } catch (error) {
          trace("PLAYTIME_ERROR " + String(error));
        }

        return nativePlay.apply(this, args);
      };
    }

    globalThis.__VIICORD_SAFE_PATCHED = true;

    const finalDiscordLayer = viicordInstallDiscordSoundLayer();

    trace(
      "HOOK_ACTIVE safe=true transport=blob globalAudio=false targets=" +
      Object.keys(globalThis.__VIICORD_SAFE_SOUNDS).join(",") +
      " needles=" +
      Object.keys(globalThis.__VIICORD_SAFE_NEEDLES).length +
      " soundUtils=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.soundUtils) +
      " desktopNotifications=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.desktop) +
      " dispatcher=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.dispatcher) +
      " webAudio=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.webAudio) +
      " notification=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.notification)
    );

    return (
      "ViiCord safe blob audio hook active; soundUtils=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.soundUtils) +
      "; desktopNotifications=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.desktop) +
      "; dispatcher=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.dispatcher) +
      "; webAudio=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.webAudio) +
      "; notification=" +
      Boolean(finalDiscordLayer && finalDiscordLayer.notification)
    );

  })();`;
}

async function inject(webContents) {
  try {
    if (!webContents || webContents.isDestroyed()) return;
    const payload = readPayload();
    const result = await webContents.executeJavaScript(buildRendererCode(payload), true);
    log(
      `inject ok; loaderVersion=${LOADER_VERSION}; ` +
      `targets=${Object.keys(payload.sounds).join(",") || "<none>"}; ` +
      `needles=${Object.keys(payload.needles).length}; result=${String(result)}`
    );
  } catch (error) {
    log(`inject failed: ${error?.message || error}`);
  }
}

function getContentsType(wc) {
  try {
    return typeof wc.getType === "function" ? String(wc.getType()) : "unknown";
  } catch {
    return "unknown";
  }
}

function getContentsUrl(wc) {
  try {
    return typeof wc.getURL === "function" ? String(wc.getURL()).slice(0, 180) : "";
  } catch {
    return "";
  }
}

// V1.3.7 GAME MODE:
// Discord peut créer d'autres WebContents quand un jeu / l'overlay est actif.
// Avant, ViiCord ne suivait que les BrowserWindow. On attache désormais le hook
// à TOUS les WebContents Electron existants et futurs.
function scheduleInject(wc, delay = 250) {
  try {
    if (!wc || wc.isDestroyed()) return;

    if (wc.__VIICORD_SAFE_INJECT_TIMER) {
      try {
        clearTimeout(
          wc.__VIICORD_SAFE_INJECT_TIMER
        );
      } catch {}
    }

    wc.__VIICORD_SAFE_INJECT_TIMER =
      setTimeout(() => {
        try {
          wc.__VIICORD_SAFE_INJECT_TIMER = null;
          inject(wc);
        } catch {}
      }, delay);
  } catch {}
}

function attachContents(wc) {
  try {
    if (!wc || wc.isDestroyed()) return;

    if (!wc.__VIICORD_SAFE_ATTACHED) {
      wc.__VIICORD_SAFE_ATTACHED = true;

      log(
        `attach webContents id=${String(wc.id || "?")} ` +
        `type=${getContentsType(wc)} url=${getContentsUrl(wc) || "<empty>"}`
      );

      wc.on("console-message", (...args) => {
        try {
          const strings =
            args.filter(
              v => typeof v === "string"
            );

          const message =
            strings.find(
              v => v.includes("[ViiCordSafe]")
            );

          if (message) {
            const chosen = /^\[ViiCordSafe\] STREAM_BOOST_SET value=(\d{3,4})$/.exec(message.trim());
            if (chosen) saveStreamSetting("streamBoost", Math.max(100, Math.min(1000, Number(chosen[1]))));
            const guard = /^\[ViiCordSafe\] STREAM_PROTECT_SET value=([01])$/.exec(message.trim());
            if (guard) saveStreamSetting("streamProtect", guard[1] === "1");

            log(
              `renderer id=${String(wc.id || "?")} ` +
              `type=${getContentsType(wc)} ${message}`
            );
          }
        } catch {}
      });

      wc.on("dom-ready", () => {
        log(
          `dom-ready id=${String(wc.id || "?")} ` +
          `type=${getContentsType(wc)} url=${getContentsUrl(wc) || "<empty>"}`
        );

        scheduleInject(wc, 180);
      });

      wc.on("did-finish-load", () => {
        log(
          `did-finish-load id=${String(wc.id || "?")} ` +
          `type=${getContentsType(wc)} url=${getContentsUrl(wc) || "<empty>"}`
        );

        scheduleInject(wc, 320);
      });

      wc.on("did-navigate", () => {
        scheduleInject(wc, 350);
      });

      wc.on("did-navigate-in-page", () => {
        scheduleInject(wc, 350);
      });
    }

    // Single startup attempt instead of 120/700/1800 ms bursts.
    scheduleInject(wc, 450);
  } catch (error) {
    log(
      `webContents attach failed: ${error?.message || error}`
    );
  }
}

function attachWindow(win) {
  try {
    if (!win || win.isDestroyed()) return;
    attachContents(win.webContents);
  } catch (error) {
    log(`window attach failed: ${error?.message || error}`);
  }
}

function injectAllContents() {
  let count = 0;

  try {
    if (webContents && typeof webContents.getAllWebContents === "function") {
      for (const wc of webContents.getAllWebContents()) {
        try {
          attachContents(wc);
          scheduleInject(wc, 120);
          count++;
        } catch {}
      }
    }
  } catch (error) {
    log(`getAllWebContents failed: ${error?.message || error}`);
  }

  // Fallback pour les versions Electron où getAllWebContents serait indisponible.
  if (count === 0) {
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          attachWindow(win);
          scheduleInject(win.webContents, 120);
          count++;
        } catch {}
      }
    } catch {}
  }

  return count;
}

app.on("web-contents-created", (_event, wc) => {
  try {
    log(
      `web-contents-created id=${String(wc?.id || "?")} ` +
      `type=${getContentsType(wc)}`
    );
    attachContents(wc);
  } catch {}
});

app.on("browser-window-created", (_event, win) => attachWindow(win));

app.whenReady().then(() => {
  const count = injectAllContents();
  log(`initial all-webcontents scan count=${count}`);
});

fs.watchFile(CONFIG, { interval: 1200, persistent: false }, () => {
  const count = injectAllContents();
  log(`config updated; reinjected webContents=${count}`);
});

log(
  "safe blob runtime loader registered; " +
  "gameMode=webcontents-events; " +
  "periodicScan=false; factoryRequires=0"
);