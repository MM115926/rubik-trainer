// Firebase auth + Firestore data layer for the Rubik app.
// Loaded as type="module". External CDN imports work because tauri CSP = null.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithCredential, signOut, onAuthStateChanged,
  setPersistence, browserLocalPersistence,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, deleteDoc, addDoc,
  collection, query, where, getDocs, onSnapshot, orderBy,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const CFG = window.RK_AUTH_CONFIG;
const app = initializeApp(CFG.firebase);
const auth = getAuth(app);
const db = getFirestore(app);
// surface Firebase errors to the UI (release build has no devtools)
function notify(tag, e){ const msg = tag + ": " + (e && e.message || e);
  console.warn(msg); try{ window.dispatchEvent(new CustomEvent("rk-fb-error",{detail:msg})); }catch{} }

// Session persistence: keep the user logged in across app restarts.
setPersistence(auth, browserLocalPersistence).catch(e => notify("persistence", e));

const T = window.__TAURI__;            // global tauri (withGlobalTauri)
const invoke = T.core.invoke;
const openUrl = (T.opener && T.opener.openUrl) || (u => window.open(u));

/* ---------- PKCE helpers ---------- */
function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function pkce() {
  const v = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return { verifier: v, challenge: b64url(new Uint8Array(digest)) };
}

/* ---------- Google sign-in via desktop loopback ---------- */
async function googleSignIn() {
  if (CFG.googleClientId.startsWith("PASTE_"))
    throw new Error("Falta googleClientId en auth-config.js");
  const port = await invoke("oauth_start");
  const redirectUri = `http://127.0.0.1:${port}`;
  const { verifier, challenge } = await pkce();
  const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: CFG.googleClientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    code_challenge: challenge,
    code_challenge_method: "S256",
    access_type: "online",
    prompt: "select_account",
  });
  await openUrl(url);
  const query = await invoke("oauth_wait");          // "code=...&..." or "error=..."
  const p = new URLSearchParams(query);
  if (p.get("error")) throw new Error("Google: " + p.get("error"));
  const code = p.get("code");
  if (!code) throw new Error("No se recibió código de Google");
  const idToken = await invoke("oauth_exchange", {
    code,
    codeVerifier: verifier,
    redirectUri,
    clientId: CFG.googleClientId,
    clientSecret: CFG.googleClientSecret,
  });
  await signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
}

/* ---------- Cloud data layer (users/{uid}) with localStorage fallback ---------- */
let cache = {};
let curUser = null;
let writeTimer = 0;

function lsGet(k) { try { return JSON.parse(localStorage.getItem("rk_" + k)); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem("rk_" + k, JSON.stringify(v)); } catch {} }

// perfil: nombre/foto personalizados sobreescriben los de Google
function profName(){ return cache.profileName || (curUser && curUser.displayName) || ""; }
function profPhoto(){ return cache.profilePhoto || (curUser && curUser.photoURL) || ""; }
function userInfo(){ return curUser ? { uid:curUser.uid, name:profName(), email:curUser.email, photo:profPhoto() } : null; }

async function loadDoc() {
  if (!curUser) { cache = {}; return; }
  try {
    const snap = await getDoc(doc(db, "users", curUser.uid));
    cache = snap.exists() ? snap.data() : {};
  } catch (e) { notify("leer datos (Firestore)", e); cache = {}; }
}
function flushDoc() {
  if (!curUser) return;
  clearTimeout(writeTimer);
  writeTimer = setTimeout(async () => {
    try { await setDoc(doc(db, "users", curUser.uid), cache, { merge: true }); }
    catch (e) { notify("guardar datos (Firestore)", e); }
  }, 600);
}

const RKCloud = {
  get user() { return curUser; },
  get(key, dflt) {
    const v = (key in cache) ? cache[key] : lsGet(key);
    return (v === null || v === undefined) ? dflt : v;
  },
  set(key, val) {
    cache[key] = val;
    lsSet(key, val);          // always mirror locally so offline works
    flushDoc();
  },
};
window.RKCloud = RKCloud;

/* ---------- Social: public profile + friends + leaderboard ---------- */
function genCode(uid){ return "RBX-" + String(uid||"").replace(/[^a-zA-Z0-9]/g,"").slice(0,5).toUpperCase(); }

async function ensurePublic(u){
  if(!u) return;
  let code = cache.friendCode;
  if(!code){ code = genCode(u.uid); cache.friendCode = code; lsSet("friendCode", code); flushDoc(); }
  try{
    await setDoc(doc(db,"public",u.uid), {
      uid:u.uid, name:profName(), photo:profPhoto(), friendCode:code,
      bestSingle: (cache.records && cache.records.bestSingle!=null) ? cache.records.bestSingle : null,
      bestAo5: (cache.records && cache.records.bestAo5!=null) ? cache.records.bestAo5 : null,
      streak: (cache.streak && cache.streak.current) ? cache.streak.current : 0,
      updatedAt: Date.now(),
    }, { merge:true });
  }catch(e){ notify("perfil público", e); }
}
async function syncPublic(stats){
  if(!curUser) return;
  try{ await setDoc(doc(db,"public",curUser.uid), Object.assign({uid:curUser.uid,updatedAt:Date.now()},stats||{}), {merge:true}); }
  catch(e){ notify("sync público", e); }
}
function pairId(a,b){ return [a,b].sort().join("_"); }
async function findByCode(code){
  code = String(code).trim().toUpperCase();
  const qs = await getDocs(query(collection(db,"public"), where("friendCode","==",code)));
  return qs.empty ? null : qs.docs[0].data();
}
async function listFriendUids(){
  if(!curUser) return [];
  const qs = await getDocs(query(collection(db,"friendships"), where("members","array-contains",curUser.uid)));
  return qs.docs.map(d=> (d.data().members||[]).find(m=>m!==curUser.uid)).filter(Boolean);
}
// enviar solicitud por código
async function sendRequest(code){
  if(!curUser) throw new Error("Inicia sesión primero");
  const target = await findByCode(code);
  if(!target) throw new Error("Código no encontrado (¿tu amigo ha iniciado sesión al menos una vez?)");
  if(target.uid===curUser.uid) throw new Error("Ese es tu propio código");
  const friends = await listFriendUids();
  if(friends.includes(target.uid)) throw new Error("Ya sois amigos");
  await setDoc(doc(db,"friendRequests", curUser.uid+"_"+target.uid), {
    from:curUser.uid, to:target.uid,
    fromName:curUser.displayName||"", fromPhoto:curUser.photoURL||"", fromCode:cache.friendCode||"",
    ts:Date.now(),
  });
  return target;
}
// solicitudes recibidas
async function incomingRequests(){
  if(!curUser) return [];
  const qs = await getDocs(query(collection(db,"friendRequests"), where("to","==",curUser.uid)));
  return qs.docs.map(d=>Object.assign({id:d.id}, d.data()));
}
async function acceptRequest(req){
  if(!curUser) return;
  await setDoc(doc(db,"friendships", pairId(curUser.uid,req.from)), { members:[curUser.uid,req.from].sort(), ts:Date.now() });
  try{ await deleteDoc(doc(db,"friendRequests", req.id)); }catch(e){ notify("borrar solicitud", e); }
  // avisar al que envió la solicitud de que la aceptaste
  try{ await addDoc(collection(db,"notifications"), {
    to:req.from, from:curUser.uid, fromName:profName(), fromPhoto:profPhoto(),
    type:"accept", ts:Date.now(),
  }); }catch(e){ notify("notificar", e); }
}
async function fetchNotifications(){
  if(!curUser) return [];
  const qs = await getDocs(query(collection(db,"notifications"), where("to","==",curUser.uid)));
  return qs.docs.map(d=>Object.assign({id:d.id}, d.data()));
}
async function clearNotification(id){ try{ await deleteDoc(doc(db,"notifications",id)); }catch(e){ notify("borrar aviso", e); } }
async function rejectRequest(req){ try{ await deleteDoc(doc(db,"friendRequests", req.id)); }catch(e){ notify("borrar solicitud", e); } }
async function removeFriend(uid){
  if(!curUser) return;
  try{ await deleteDoc(doc(db,"friendships", pairId(curUser.uid,uid))); }
  catch(e){ notify("eliminar amigo", e); throw e; }
}
async function setProfile(p){
  if(!curUser) throw new Error("Inicia sesión primero");
  if(p.name!=null){ cache.profileName=p.name; lsSet("profileName",p.name); }
  if(p.photo!=null){ cache.profilePhoto=p.photo; lsSet("profilePhoto",p.photo); }
  flushDoc();
  try{ await setDoc(doc(db,"public",curUser.uid),{uid:curUser.uid,name:profName(),photo:profPhoto(),updatedAt:Date.now()},{merge:true}); }
  catch(e){ notify("guardar perfil",e); }
  window.dispatchEvent(new CustomEvent("rk-auth",{detail:{user:userInfo()}}));
}

async function getLeaderboard(){
  const ids = [curUser && curUser.uid, ...(await listFriendUids())].filter(Boolean);
  const rows=[];
  for(const id of ids){
    try{ const s=await getDoc(doc(db,"public",id)); if(s.exists()) rows.push(Object.assign({me:id===(curUser&&curUser.uid)},s.data())); }
    catch(e){ notify("leer perfil", e); }
  }
  return rows;
}
/* ---------- Presencia (online) + chat ---------- */
async function touchPresence(){
  if(!curUser) return;
  try{ await setDoc(doc(db,"public",curUser.uid), { lastSeen: Date.now() }, { merge:true }); }
  catch(e){ /* silencioso: presencia no es crítica */ }
}
let presenceTimer = 0;
function startPresence(){
  touchPresence();
  clearInterval(presenceTimer);
  presenceTimer = setInterval(touchPresence, 45000);
  window.addEventListener("focus", touchPresence);
}
function chatDocId(other){ return pairId(curUser.uid, other); }
async function ensureChat(other){
  await setDoc(doc(db,"chats",chatDocId(other)),
    { members:[curUser.uid, other].sort(), ts:Date.now() }, { merge:true });
}
async function sendMessage(other, text){
  if(!curUser) throw new Error("Inicia sesión");
  text = String(text||"").trim(); if(!text) return;
  await ensureChat(other);
  await addDoc(collection(db,"chats",chatDocId(other),"messages"),
    { from:curUser.uid, text:text.slice(0,2000), ts:Date.now() });
  // aviso para el destinatario (se mostrará si no tiene el chat abierto)
  try{ await addDoc(collection(db,"notifications"), {
    to:other, from:curUser.uid, fromName:profName(), type:"msg", text:text.slice(0,200), ts:Date.now() }); }catch(e){}
}
function watchMessages(other, cb){
  const qq = query(collection(db,"chats",chatDocId(other),"messages"), orderBy("ts"));
  return onSnapshot(qq, snap => cb(snap.docs.map(d=>d.data())), e => notify("chat", e));
}
async function sendChatImage(other, dataUrl){
  if(!curUser) throw new Error("Inicia sesión");
  if(!dataUrl) return;
  await ensureChat(other);
  await addDoc(collection(db,"chats",chatDocId(other),"messages"),
    { from:curUser.uid, img:dataUrl, ts:Date.now() });
  try{ await addDoc(collection(db,"notifications"), {
    to:other, from:curUser.uid, fromName:profName(), type:"msg", text:"📷 Foto", ts:Date.now() }); }catch(e){}
}
// avisos en vivo (mensajes, aceptaciones, invitaciones a fiesta de música)
function watchNotifications(cb){
  if(!curUser) return ()=>{};
  const qq = query(collection(db,"notifications"), where("to","==",curUser.uid));
  return onSnapshot(qq, snap => {
    snap.docChanges().forEach(ch => { if(ch.type==="added") cb(Object.assign({id:ch.doc.id}, ch.doc.data())); });
  }, e => {});
}

/* ---------- Escuchar música juntos (party) ---------- */
function partyDocId(other){ return pairId(curUser.uid, other); }
async function partyJoin(other){
  await setDoc(doc(db,"parties",partyDocId(other)),
    { members:[curUser.uid, other].sort(), ts:Date.now() }, { merge:true });
}
async function partyAddTrack(other, track){
  const ref = doc(db,"parties",partyDocId(other));
  const s = await getDoc(ref); const d = s.exists()?s.data():{};
  const queue = (d.queue||[]).concat([track]);
  const upd = { queue, ts:Date.now() };
  if(d.idx==null){ upd.idx=0; upd.playing=true; upd.trackStart=Date.now(); }
  await setDoc(ref, upd, { merge:true });
}
async function partySet(other, fields){
  await setDoc(doc(db,"parties",partyDocId(other)), Object.assign({ts:Date.now()}, fields), { merge:true });
}
function watchParty(other, cb){
  return onSnapshot(doc(db,"parties",partyDocId(other)), s => cb(s.exists()?s.data():null), e => {});
}
async function inviteParty(other){
  try{ await addDoc(collection(db,"notifications"),
    { to:other, from:curUser.uid, fromName:profName(), type:"party", ts:Date.now() }); }catch(e){}
}

/* ---------- Chat de voz (WebRTC, señalización por Firestore) ---------- */
function callRef(other){ return doc(db,"calls",pairId(curUser.uid,other)); }
async function callStart(other, offer){
  await setDoc(callRef(other), { members:[curUser.uid,other].sort(), caller:curUser.uid, offer, answer:null, ts:Date.now() });
  try{ await addDoc(collection(db,"notifications"), { to:other, from:curUser.uid, fromName:profName(), type:"call", ts:Date.now() }); }catch(e){}
}
async function callSetAnswer(other, answer){ await setDoc(callRef(other), { answer }, { merge:true }); }
async function callAddCandidate(other, who, cand){ await addDoc(collection(db,"calls",pairId(curUser.uid,other),who), cand); }
function watchCall(other, cb){ return onSnapshot(callRef(other), s=>cb(s.exists()?s.data():null), e=>{}); }
function watchCandidates(other, who, cb){
  return onSnapshot(collection(db,"calls",pairId(curUser.uid,other),who),
    snap => snap.docChanges().forEach(ch=>{ if(ch.type==="added") cb(ch.doc.data()); }), e=>{});
}
async function callEnd(other){ try{ await deleteDoc(callRef(other)); }catch(e){} }

window.RKSocial = {
  get code(){ return cache.friendCode || (curUser?genCode(curUser.uid):null); },
  get ready(){ return !!curUser; },
  get myUid(){ return curUser && curUser.uid; },
  sendRequest, incomingRequests, acceptRequest, rejectRequest, removeFriend,
  leaderboard: getLeaderboard,
  notifications: fetchNotifications, clearNotification,
  syncPublic, setProfile,
  sendMessage, sendChatImage, watchMessages, touchPresence, watchNotifications,
  partyJoin, partyAddTrack, partySet, watchParty, inviteParty,
  callStart, callSetAnswer, callAddCandidate, watchCall, watchCandidates, callEnd,
  get profile(){ return { name:profName(), photo:profPhoto() }; },
};

/* ---------- Admin + actualizaciones (manifiesto en Firestore) ---------- */
const ADMIN_EMAIL = CFG.adminEmail;
function isAdmin(){ return !!(curUser && ADMIN_EMAIL && curUser.email === ADMIN_EMAIL); }
async function getAppUpdate(){
  try{ const s = await getDoc(doc(db,"config","appUpdate")); return s.exists() ? s.data() : null; }
  catch(e){ notify("leer actualización", e); return null; }
}
async function setAppUpdate(d){
  if(!isAdmin()) throw new Error("Solo el administrador puede publicar actualizaciones");
  await setDoc(doc(db,"config","appUpdate"),
    Object.assign({ ts:Date.now(), by:curUser.email }, d), { merge:true });
}
window.RKAdmin = {
  get isAdmin(){ return isAdmin(); },
  get email(){ return (curUser && curUser.email) || null; },
  getAppUpdate, setAppUpdate,
};

/* ---------- Public auth API + events ---------- */
window.RKAuth = {
  signIn: googleSignIn,
  signOut: () => signOut(auth),
  get user() { return curUser; },
};

onAuthStateChanged(auth, async (u) => {
  curUser = u;
  await loadDoc();
  await ensurePublic(u);
  if(u) startPresence();
  window.dispatchEvent(new CustomEvent("rk-auth", { detail: { user: userInfo() } }));
});
