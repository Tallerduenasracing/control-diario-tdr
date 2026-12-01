/* Control Diario TDR — conexión a la nube (Supabase).
   Expone window.claude.use('db' | 'assets' | 'downloads') con la misma forma que usa la app,
   para que index.html funcione igual fuera de Claude. También maneja el inicio de sesión. */
(function () {
  'use strict';
  const URL_SB = 'https://ynekspccbxeuhvyhcbtq.supabase.co';
  const LLAVE = 'sb_publishable_NdEbC9xLF1Xb49U8300Peg_swdFPnfq';
  const sb = window.supabase.createClient(URL_SB, LLAVE, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  window.TDR_SB = sb;

  /* ---------- Utilidades ---------- */
  const nuevoId = () => {
    const a = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const b = crypto.getRandomValues(new Uint8Array(20));
    return Array.from(b, x => a[x % a.length]).join('');
  };
  function errorCodigo(e) {
    const msg = String((e && (e.message || e.error_description)) || e || '');
    const err = new Error(msg || 'Error');
    if (/row-level security|permission|not allowed|42501/i.test(msg) || (e && e.code === '42501')) err.code = 'invalid_argument';
    else err.code = 'unavailable';
    return err;
  }

  /* ---------- Base de datos (colecciones y documentos) ---------- */
  const cache = {};          // coleccion -> Map(id -> data)
  const oyentes = {};        // coleccion -> [{tipo:'col'|'doc', id, cb, err}]
  const canales = {};

  function snapCol(col) {
    const m = cache[col] || new Map();
    return { docs: Array.from(m, ([id, data]) => ({ id, data: () => data, exists: true })), metadata: { fromCache: false } };
  }
  function avisar(col) {
    for (const o of oyentes[col] || []) {
      try {
        if (o.tipo === 'col') o.cb(snapCol(col));
        else { const d = (cache[col] || new Map()).get(o.id); o.cb({ id: o.id, exists: d !== undefined, data: () => d, metadata: { fromCache: false } }); }
      } catch (e) { console.error(e); }
    }
  }
  async function cargar(col) {
    const { data, error } = await sb.from('docs').select('id,data').eq('coleccion', col);
    if (error) throw errorCodigo(error);
    cache[col] = new Map(data.map(r => [r.id, r.data]));
    avisar(col);
  }
  function suscribir(col, o) {
    (oyentes[col] = oyentes[col] || []).push(o);
    if (cache[col]) { avisar(col); }
    if (!canales[col]) {
      canales[col] = sb.channel('docs-' + col)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'coleccion=eq.' + col }, p => {
          const m = cache[col] = cache[col] || new Map();
          if (p.eventType === 'DELETE') m.delete(p.old && p.old.id);
          else if (p.new) m.set(p.new.id, p.new.data);
          avisar(col);
        })
        .subscribe();
      cargar(col).catch(e => { for (const x of oyentes[col] || []) x.err && x.err(e); });
    }
  }
  function refPara(col, id) {
    return {
      id,
      async set(datos) {
        const limpio = JSON.parse(JSON.stringify(datos));
        const { error } = await sb.from('docs').upsert({ dueno: miId, coleccion: col, id, data: limpio, actualizado: new Date().toISOString() }, { onConflict: 'dueno,coleccion,id' });
        if (error) throw errorCodigo(error);
        (cache[col] = cache[col] || new Map()).set(id, limpio); avisar(col);
      },
      async delete() {
        const { error } = await sb.from('docs').delete().eq('coleccion', col).eq('id', id);
        if (error) throw errorCodigo(error);
        cache[col] && cache[col].delete(id); avisar(col);
      },
      onSnapshot(cb, err) { suscribir(col, { tipo: 'doc', id, cb, err }); return () => {}; }
    };
  }
  const db = {
    collection(col) {
      return {
        doc: (id) => refPara(col, id || nuevoId()),
        onSnapshot(cb, err) { suscribir(col, { tipo: 'col', cb, err }); return () => {}; }
      };
    },
    doc(ruta) { const [col, id] = String(ruta).split('/'); return refPara(col, id); }
  };
  // Al volver a la app (el cel estuvo dormido), recargar para no perder cambios.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') Object.keys(canales).forEach(c => cargar(c).catch(() => {}));
  });

  /* ---------- Fotos de tickets ---------- */
  const assets = {
    async upload(blob, opts) {
      const tipo = (opts && opts.type) || blob.type || 'image/jpeg';
      const ext = tipo.split('/')[1] || 'jpg';
      const ruta = miId + '/' + new Date().toISOString().slice(0, 7) + '/' + nuevoId() + '.' + ext;
      const { error } = await sb.storage.from('tickets').upload(ruta, blob, { contentType: tipo, upsert: false });
      if (error) throw errorCodigo(error);
      return { id: ruta };
    }
  };
  // Las imágenes de tickets vienen como src="/_blob/<ruta>": se cambian por un enlace firmado.
  async function resolverTickets(raiz) {
    const imgs = (raiz.querySelectorAll ? raiz : document).querySelectorAll('img[src*="/_blob/"]');
    for (const img of imgs) {
      const ruta = decodeURIComponent(img.getAttribute('src').split('/_blob/')[1] || '');
      img.removeAttribute('src');
      if (!ruta) continue;
      const { data } = await sb.storage.from('tickets').createSignedUrl(ruta, 3600);
      if (data && data.signedUrl) img.src = data.signedUrl;
    }
  }
  new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) resolverTickets(n); })
    .observe(document.documentElement, { childList: true, subtree: true });

  /* ---------- Descargas (PDF) ---------- */
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data], { type: 'application/pdf' });
      const archivo = new File([blob], filename, { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      if (navigator.canShare && navigator.canShare({ files: [archivo] })) ofrecerCompartir(archivo);
      return { status: 'saved' };
    }
  };
  function ofrecerCompartir(archivo) {
    const viejo = document.getElementById('tdrCompartir'); if (viejo) viejo.remove();
    const d = document.createElement('div'); d.id = 'tdrCompartir'; d.className = 'tdr-compartir';
    d.innerHTML = '<span>PDF descargado</span><button type="button">Enviar por WhatsApp…</button><button type="button" class="x" aria-label="Cerrar">✕</button>';
    d.querySelector('button').onclick = async () => { try { await navigator.share({ files: [archivo], title: archivo.name }); } catch (_) {} d.remove(); };
    d.querySelector('.x').onclick = () => d.remove();
    document.body.appendChild(d);
    setTimeout(() => d.remove(), 30000);
  }

  /* ---------- Inicio de sesión ---------- */
  const estilos = document.createElement('style');
  estilos.textContent = `
  .tdr-login{position:fixed;inset:0;z-index:100;background:var(--fondo,#05070B);display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto}
  .tdr-login form{width:100%;max-width:380px;display:flex;flex-direction:column;gap:12px}
  .tdr-login img{width:96px;margin:0 auto 4px;display:block}
  .tdr-login h1{font-family:var(--letra-marca,'Saira'),sans-serif;font-style:italic;font-weight:900;font-size:28px;text-align:center;margin:0;color:#F5F7FA;text-transform:uppercase}
  .tdr-login h1 span{color:var(--rojo,#D81F32)}
  .tdr-login p{color:var(--texto-2,#A8AFBA);font-size:14px;text-align:center;margin:0 0 8px}
  .tdr-login label{font-size:13px;color:var(--texto-2,#A8AFBA);display:flex;flex-direction:column;gap:6px}
  .tdr-login input{font:inherit;font-size:16px;padding:13px 14px;border-radius:10px;border:1px solid var(--borde,#242A32);background:var(--campo,#080B10);color:#F5F7FA}
  .tdr-login button{font:inherit;font-weight:700;font-size:16px;padding:14px;border-radius:10px;border:0;background:var(--boton,#E11D2E);color:#fff}
  .tdr-login button.sec{background:transparent;border:1px solid var(--borde,#242A32);color:#F5F7FA;font-weight:600}
  .tdr-login button:disabled{opacity:.6}
  .tdr-login .msg{font-size:14px;padding:10px 12px;border-radius:10px;background:rgba(216,31,50,.14);color:#ffb3bb}
  .tdr-login .msg.ok{background:rgba(46,158,91,.14);color:#9be3b6}
  .tdr-salir{margin-left:8px;background:transparent;border:1px solid var(--borde,#242A32);color:var(--texto-2,#A8AFBA);border-radius:8px;padding:6px 9px;font:inherit;font-size:12px}
  .tdr-compartir{position:fixed;left:12px;right:12px;bottom:calc(84px + env(safe-area-inset-bottom));z-index:90;display:flex;gap:8px;align-items:center;background:#141820;border:1px solid #242A32;border-radius:12px;padding:10px 12px;color:#F5F7FA;font-size:14px;box-shadow:0 8px 30px rgba(0,0,0,.5)}
  .tdr-compartir span{flex:1}
  .tdr-compartir button{font:inherit;font-weight:700;border:0;border-radius:8px;padding:9px 12px;background:#25D366;color:#05170c}
  .tdr-compartir button.x{background:transparent;color:#A8AFBA;padding:9px 6px}`;
  document.head.appendChild(estilos);

  function pantallaLogin(mensaje, ok) {
    let c = document.getElementById('tdrLogin');
    if (!c) { c = document.createElement('div'); c.id = 'tdrLogin'; c.className = 'tdr-login'; document.body.appendChild(c); }
    c.innerHTML = `<form autocomplete="on">
      <img src="emblema-tdr-claro.svg" alt="Taller Dueñas Racing">
      <h1>Control <span>Diario</span></h1>
      <p>Taller Dueñas Racing · Entra con tu cuenta</p>
      ${mensaje ? `<div class="msg ${ok ? 'ok' : ''}">${mensaje}</div>` : ''}
      <label>Correo<input type="email" id="tdrCorreo" autocomplete="username" required></label>
      <label>Contraseña<input type="password" id="tdrClave" autocomplete="current-password" minlength="6" required></label>
      <button type="submit" id="tdrEntrar">Entrar</button>
      <button type="button" class="sec" id="tdrCrear">Crear mi cuenta (primera vez)</button>
    </form>`;
    const f = c.querySelector('form');
    const datos = () => ({ email: c.querySelector('#tdrCorreo').value.trim(), password: c.querySelector('#tdrClave').value });
    const ocupado = (s) => c.querySelectorAll('button').forEach(b => b.disabled = s);
    f.onsubmit = async (ev) => {
      ev.preventDefault(); ocupado(true);
      const { error } = await sb.auth.signInWithPassword(datos());
      ocupado(false);
      if (error) pantallaLogin(/confirm/i.test(error.message) ? 'Primero confirma tu correo: abre el mensaje que te llegó y toca el enlace.' : 'Correo o contraseña incorrectos.');
    };
    c.querySelector('#tdrCrear').onclick = async () => {
      if (!f.reportValidity()) return;
      ocupado(true);
      const { data, error } = await sb.auth.signUp({ ...datos(), options: { emailRedirectTo: location.origin + location.pathname } });
      ocupado(false);
      if (error) return pantallaLogin(/already/i.test(error.message) ? 'Ese correo ya tiene cuenta. Usa "Entrar".' : 'No se pudo crear la cuenta: ' + error.message);
      if (!data.session) pantallaLogin('¡Cuenta creada! Te llegó un correo de confirmación: ábrelo y toca el enlace (si la página que abre no carga, no importa: tu cuenta ya queda confirmada). Luego regresa aquí y toca "Entrar".', true);
    };
  }

  /* ---------- Accesos (solo el administrador) ---------- */
  let miId = null, miCorreo = '', soyAdmin = false;
  window.TDR_accesos = {
    get esAdmin() { return soyAdmin; },
    get correo() { return miCorreo; },
    async listar() {
      const { data, error } = await sb.from('permitidos').select('email,es_admin,nota,agregado').order('agregado');
      if (error) throw errorCodigo(error);
      return data;
    },
    async agregar(email, nota) {
      const { error } = await sb.from('permitidos').insert({ email: String(email).trim().toLowerCase(), nota: nota || '' });
      if (error) throw new Error(/duplicate/i.test(error.message) ? 'Ese correo ya tiene acceso.' : 'No se pudo agregar el correo.');
    },
    async quitar(email) {
      const { error } = await sb.from('permitidos').delete().eq('email', email);
      if (error) throw new Error('No se pudo quitar el acceso.');
    }
  };

  let arrancada = false;
  async function conSesion(sesion) {
    miId = sesion.user.id; miCorreo = (sesion.user.email || '').toLowerCase();
    const { data } = await sb.from('permitidos').select('email,es_admin').eq('email', miCorreo).limit(1);
    soyAdmin = !!(data && data[0] && data[0].es_admin);
    if (!data || !data.length) {
      pantallaLogin('Tu cuenta (' + String(sesion.user.email).replace(/[<>&"]/g, '') + ') todavía no tiene acceso. Pídele al encargado principal que agregue tu correo en <b>Fondo del jefe → Personas con acceso</b> y vuelve a entrar.');
      await sb.auth.signOut();
      return;
    }
    const l = document.getElementById('tdrLogin'); if (l) l.remove();
    if (!document.getElementById('tdrSalir')) {
      const b = document.createElement('button'); b.id = 'tdrSalir'; b.className = 'tdr-salir'; b.type = 'button'; b.textContent = 'Salir';
      b.onclick = async () => { if (confirm('¿Cerrar sesión en este celular?')) { await sb.auth.signOut(); location.reload(); } };
      const barra = document.querySelector('.barra-in'); if (barra) barra.appendChild(b);
    }
    if (!arrancada) { arrancada = true; window.dispatchEvent(new Event('tdr-listo')); }
  }

  window.claude = {
    use(nombre) {
      if (nombre === 'db') return Promise.resolve(db);
      if (nombre === 'assets') return Promise.resolve(assets);
      if (nombre === 'downloads') return Promise.resolve(downloads);
      return Promise.resolve(null);
    }
  };

  // La app espera este evento para arrancar (ya con sesión iniciada).
  window.TDR_esperarSesion = new Promise(resolve => {
    window.addEventListener('tdr-listo', resolve, { once: true });
  });
  sb.auth.onAuthStateChange((evento, sesion) => {
    if (sesion && (evento === 'SIGNED_IN' || evento === 'INITIAL_SESSION')) setTimeout(() => conSesion(sesion), 0);
    else if (!sesion && evento === 'INITIAL_SESSION') pantallaLogin();
  });

  // Service worker para que se instale como app.
  if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
})();
