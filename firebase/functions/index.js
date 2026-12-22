/* Maré: avisos no celular (Firebase Cloud Functions) */
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();
setGlobalOptions({ region: "southamerica-east1", maxInstances: 2, memory: "256MiB" });

const db = admin.firestore();
const TZ = "America/Sao_Paulo";

const hoje = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const minutosAgora = (d = new Date()) => {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const g = t => +p.find(x => x.type === t).value;
  return g("hour") * 60 + g("minute");
};
/* Horário do lembrete arredondado para cima, de 5 em 5 minutos (ex.: 08:07 vira 08:10) */
const hhmm = m => String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const slotDe = t => hhmm((Math.ceil((+t.slice(0, 2) * 60 + +t.slice(3)) / 5) * 5) % 1440);
const slotsDe = pills => [...new Set((Array.isArray(pills) ? pills : []).filter(p => p && /^\d\d:\d\d$/.test(p.t || "")).map(p => slotDe(p.t)))].sort();
const okData = s => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s);
const addDias = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
/* Consultas e exames da gestação: aviso na véspera às 20h e no dia (2 horas antes, ou às 7h se não houver horário).
   Cada aviso vira uma chave "AAAA-MM-DDTHH:MM" (horário de Brasília), sempre de 5 em 5 minutos. */
function avisosDoEvento(e) {
  if (!e || !okData(e.d)) return [];
  const r = [[addDias(e.d, -1) + "T20:00", "vespera"]];
  if (/^\d\d:\d\d$/.test(e.hr || "")) {
    let m = +e.hr.slice(0, 2) * 60 + +e.hr.slice(3) - 120, d = e.d;
    m -= ((m % 5) + 5) % 5;
    if (m < 0) { m += 1440; d = addDias(d, -1); }
    r.push([d + "T" + hhmm(m), "antes"]);
  } else r.push([e.d + "T07:00", "dia"]);
  return r;
}
const agendaDe = (S, agora) => {
  const G = (S && S.gest) || {};
  if (!G.ativa || !Array.isArray(G.ev)) return [];
  return [...new Set(G.ev.flatMap(e => avisosDoEvento(e).map(x => x[0])).filter(k => k > agora))].sort().slice(0, 60);
};
const dias = (a, b) => Math.round((Date.parse(a + "T12:00:00Z") - Date.parse(b + "T12:00:00Z")) / 864e5);

/* Média dos últimos ciclos registrados (igual ao app) */
function mediaCiclo(st) {
  const s = [...new Set(Array.isArray(st) ? st : [])].filter(okData).sort(), iv = [];
  for (let i = 1; i < s.length; i++) { const d = dias(s[i], s[i - 1]); if (d >= 21 && d <= 45) iv.push(d); }
  const u = iv.slice(-6);
  return u.length >= 2 ? Math.round(u.reduce((a, b) => a + b, 0) / u.length) : 0;
}

/* Mesma conta do app: d = dias desde o início da última menstruação */
function ciclo(S, t) {
  if (!S || !okData(S.last)) return null;
  const media = S.autoc !== false ? mediaCiclo(S.starts) : 0;
  const c = Math.min(45, Math.max(21, media || +S.cyc || 28));
  const d = dias(t, S.last);
  if (d < 0) return null;
  return { c, d, atraso: d - c };
}

async function tokensDe(uid) {
  if (!uid) return [];
  const s = await db.doc("tokens/" + uid).get();
  const l = s.exists ? s.get("lista") : [];
  return Array.isArray(l) ? l.filter(x => typeof x === "string" && x) : [];
}

async function enviar(uid, title, body, tag) {
  const tokens = await tokensDe(uid);
  if (!tokens.length) return 0;
  const r = await admin.messaging().sendEachForMulticast({
    tokens,
    data: { title, body, tag: tag || "mare", url: "/" },
    webpush: { headers: { Urgency: "high", TTL: "43200" } }
  });
  const ruins = [];
  r.responses.forEach((x, i) => {
    const c = x.error && x.error.code;
    if (!x.success && (c === "messaging/registration-token-not-registered" || c === "messaging/invalid-registration-token" || c === "messaging/invalid-argument")) ruins.push(tokens[i]);
  });
  if (ruins.length) await db.doc("tokens/" + uid).update({ lista: admin.firestore.FieldValue.arrayRemove(...ruins) }).catch(() => {});
  return r.successCount;
}

/* Evita mandar o mesmo aviso duas vezes no mesmo dia */
async function jaEnviado(casal, chave, t) {
  const ref = db.doc("envios/" + casal);
  return db.runTransaction(async tx => {
    const s = await tx.get(ref);
    let dia = s.exists ? s.get("dia") : "";
    let l = s.exists ? s.get("chaves") || [] : [];
    if (dia !== t) { dia = t; l = []; }
    if (l.includes(chave)) return true;
    l.push(chave);
    tx.set(ref, { dia, chaves: l });
    return false;
  });
}

/* Casal LGBT+: troca "ele/ela" pelos nomes. Para quem acompanha, troca as formas de "ela"; para quem registra, as de "ele". */
function N(C, para, s) {
  const r = (C && C.resumo) || {}, d = (C && C.doEle) || {};
  if (!r.lg || !s) return s;
  const A = String(r.nm || "").trim().slice(0, 30), B = String(d.nome || "").trim().slice(0, 30);
  if (para === "ele") {
    if (!A) return s;
    return s.replace(/\bDela\b/g, "De " + A).replace(/\bdela\b/g, "de " + A).replace(/\bEla\b/g, A).replace(/\bela\b/g, A);
  }
  return s.replace(/\bDele\b/g, B ? "De " + B : "Da sua parceria").replace(/\bdele\b/g, B ? "de " + B : "da sua parceria")
    .replace(/\bEle\b/g, B || "Sua parceria").replace(/\bele\b/g, B || "sua parceria");
}

const plural = n => `${n} dia${n > 1 ? "s" : ""}`;
const MSG = {
  tpm: {
    ela: ["Sua TPM começa hoje", "Cuide-se com carinho e registre como você se sente no Maré."],
    ele: ["A TPM dela começa hoje", "Abra o Maré para ver como ajudar hoje."]
  },
  menst: {
    ela: ["Sua menstruação deve começar hoje", "Quando descer, marque no Maré para ajustar as previsões."],
    ele: ["A menstruação dela deve começar hoje", "Paciência extra, um chá e uma bolsa de água quente ajudam."]
  },
  fertilEvitar: {
    ela: ["O período fértil começa hoje", "A chance de gravidez fica maior nos próximos dias. Combine com ele de usar proteção."],
    ele: ["O período fértil dela começa hoje", "A chance de gravidez fica maior nos próximos dias. Usem proteção."]
  },
  fertilTentar: {
    ela: ["O período fértil começa hoje", "Bons dias para tentar. A ovulação prevista é daqui a 5 dias."],
    ele: ["O período fértil dela começa hoje", "Bons dias para tentar. A ovulação prevista é daqui a 5 dias."]
  },
  ovulacao: {
    ela: ["Hoje é o dia previsto da ovulação", "Um dos dias mais férteis do ciclo."],
    ele: ["Hoje é o dia previsto da ovulação dela", "Um dos dias mais férteis do ciclo."]
  },
  atraso: {
    ela: n => [`Menstruação atrasada há ${plural(n)}`, "Se ela já veio, marque no Maré. Se houve relação, considere fazer um teste."],
    ele: n => [`A menstruação dela está atrasada há ${plural(n)}`, "Converse com ela com calma e carinho."]
  }
};

async function casaisComDados(fn) {
  const cs = await db.collection("casais").get();
  for (const doc of cs.docs) {
    const C = doc.data();
    if (!C.ela) continue;
    try {
      const p = await db.doc("ela/" + C.ela).get();
      if (p.exists) await fn(doc.id, C, p.data());
    } catch (e) {
      console.error("casal", doc.id, e);
    }
  }
}

/* Às 9h: TPM, menstruação prevista e atraso (para os dois) e atualização da lista de lembretes de remédio.
   Às 21h: lembrete para ela registrar o dia, só se ainda não registrou nada. */
exports.lembretesDiarios = onSchedule({ schedule: "0 9,21 * * *", timeZone: TZ }, async () => {
  const t = hoje(), noite = minutosAgora() >= 20 * 60;
  await casaisComDados(async (id, C, S) => {
    if (noite) {
      if (S.lemb21 === false) return;
      const L = S.logs && S.logs[t];
      const registrou = !!(L && Object.values(L).some(v => (Array.isArray(v) && v.length) || (typeof v === "string" && v)));
      if (!registrou && !(await jaEnviado(id, "registro", t)))
        await enviar(C.ela, "Como foi o seu dia?", "Registre o humor e os sintomas no Maré. Leva menos de um minuto.", "registro");
      return;
    }
    const sl = slotsDe(S.pills), ag = agendaDe(S, t + "T" + hhmm(minutosAgora()));
    if (sl.length || ag.length) await db.doc("lembretes/" + C.ela).set({ slots: sl, ag, casal: id, atualizado: Date.now() }, { merge: true });
    // gravidez, período de cuidado depois de uma perda e espera da primeira menstruação: sem avisos do ciclo
    const G = S.gest || {};
    if (G.ativa) return;
    if (S.luto && !S.luto.fim && t < S.luto.ate) return;
    if (G.fim && G.fimData && !(S.last && S.last > G.fimData)) return;
    const x = ciclo(S, t);
    if (!x) return;
    const flowHoje = !!(S.logs && S.logs[t] && Array.isArray(S.logs[t].flow) && S.logs[t].flow.length);
    const ev = [];
    if (x.d === x.c - 5) ev.push(["tpm", MSG.tpm.ela, MSG.tpm.ele]);
    if (x.d === x.c && !flowHoje) ev.push(["menst", MSG.menst.ela, MSG.menst.ele]);
    const modo = S.modo || "acompanhar";
    if (modo === "evitar" && x.d === x.c - 20) ev.push(["fertil", MSG.fertilEvitar.ela, MSG.fertilEvitar.ele]);
    if (modo === "engravidar" && x.d === x.c - 20) ev.push(["fertil", MSG.fertilTentar.ela, MSG.fertilTentar.ele]);
    if (modo === "engravidar" && x.d === x.c - 15) ev.push(["ovulacao", MSG.ovulacao.ela, MSG.ovulacao.ele]);
    if (x.atraso >= 1 && x.atraso <= 29 && x.atraso % 2 === 1 && !flowHoje) ev.push(["atraso" + x.atraso, MSG.atraso.ela(x.atraso), MSG.atraso.ele(x.atraso)]);
    for (const [k, a, b] of ev) {
      if (await jaEnviado(id, k, t)) continue;
      await enviar(C.ela, N(C, "ela", a[0]), N(C, "ela", a[1]), k);
      if (C.ele) await enviar(C.ele, N(C, "ele", b[0]), N(C, "ele", b[1]), k);
    }
  });
});

/* Remédios: um aviso no horário cadastrado. A cada 5 minutos, lê só quem tem remédio marcado para aquele horário. */
exports.lembretesRemedios = onSchedule({ schedule: "*/5 * * * *", timeZone: TZ }, async () => {
  const t = hoje(), agora = minutosAgora(), slot = hhmm(agora - (agora % 5));
  const q = await db.collection("lembretes").where("slots", "array-contains", slot).get();
  for (const d of q.docs) {
    try {
      const uid = d.id, cid = String(d.get("casal") || "");
      const p = await db.doc("ela/" + uid).get();
      if (!p.exists) continue;
      const S = p.data();
      let ele = "", C = {};
      if (cid) {
        const c = await db.doc("casais/" + cid).get();
        if (c.exists && c.get("ela") === uid) { C = c.data(); ele = C.ele || ""; }
      }
      const pills = Array.isArray(S.pills) ? S.pills : [];
      const tomados = S.taken && Array.isArray(S.taken[t]) ? S.taken[t] : [];
      for (let k = 0; k < pills.length; k++) {
        const pl = pills[k];
        if (!pl || !/^\d\d:\d\d$/.test(pl.t || "") || slotDe(pl.t) !== slot || tomados.includes(k)) continue;
        if (await jaEnviado(cid || uid, `p${k}@${pl.t}`, t)) continue;
        const nome = String(pl.n || "remédio").slice(0, 40);
        await enviar(uid, `Hora de tomar: ${nome}`, "Depois de tomar, marque no Maré.", "p" + k);
        // Para a parceria vai só o horário, sem o nome do remédio (privacidade).
        if (ele) await enviar(ele, N(C, "ele", "Lembrete para ela"), N(C, "ele", "É a hora do remédio dela. Que tal lembrar com carinho?"), "p" + k);
      }
    } catch (e) {
      console.error("lembrete", d.id, e);
    }
  }
});

/* Consultas e exames: a cada 5 minutos, lê só quem tem um aviso de agenda marcado para este horário. */
exports.lembretesAgenda = onSchedule({ schedule: "*/5 * * * *", timeZone: TZ }, async () => {
  const t = hoje(), agora = minutosAgora(), chave = t + "T" + hhmm(agora - (agora % 5));
  const q = await db.collection("lembretes").where("ag", "array-contains", chave).get();
  for (const d of q.docs) {
    try {
      const uid = d.id, cid = String(d.get("casal") || "");
      const p = await db.doc("ela/" + uid).get();
      if (!p.exists) continue;
      const S = p.data(), G = S.gest || {};
      if (!G.ativa || !Array.isArray(G.ev)) continue;
      let ele = "", C = {};
      if (cid) {
        const c = await db.doc("casais/" + cid).get();
        if (c.exists && c.get("ela") === uid) { C = c.data(); ele = C.ele || ""; }
      }
      for (const e of G.ev) {
        const av = avisosDoEvento(e).find(x => x[0] === chave);
        if (!av) continue;
        const tipo = String(e.t || "Consulta").slice(0, 20), nome = String(e.txt || "").slice(0, 80), loc = String(e.loc || "").slice(0, 80);
        if (await jaEnviado(cid || uid, `ag:${e.d}${e.hr || ""}:${nome.slice(0, 30)}:${av[1]}`, t)) continue;
        const corpo = nome + (e.hr ? " às " + e.hr : "") + (loc ? " · " + loc : "");
        const quando = av[1] === "vespera" ? "Amanhã" : av[1] === "antes" ? "Daqui a 2 horas" : "Hoje";
        await enviar(uid, `${quando}: ${tipo}`, corpo, "ag");
        if (ele) await enviar(ele, N(C, "ele", `${quando}: ${tipo} dela`), corpo, "ag");
      }
    } catch (e) {
      console.error("agenda", d.id, e);
    }
  }
});

/* Mudanças no casal: libido alta, pedidos dela, respostas e recados dele */
const txt = x => String((x && x.txt) || "").slice(0, 80);
exports.avisosDoCasal = onDocumentUpdated("casais/{id}", async ev => {
  const a = (ev.data && ev.data.after && ev.data.after.data()) || {};
  const b = (ev.data && ev.data.before && ev.data.before.data()) || {};
  const ra = a.resumo || {}, rb = b.resumo || {}, t = hoje(), id = ev.params.id;
  // libido alta: só para ele, uma vez por dia
  if (a.ele && ra.lib === true && ra.td === t && !(rb.lib === true && rb.td === t) && !(await jaEnviado(id, "libido", t)))
    await enviar(a.ele, "Alerta: libido alta hoje", N(a, "ele", "Ela marcou libido alta. Abra o Maré para ver as ideias."), "libido");
  // pedido novo dela: para ele
  const pa = a.pedido, pb = b.pedido;
  if (a.ele && pa && pa.id && (!pb || pb.id !== pa.id)) {
    if (pa.urg) await enviar(a.ele, N(a, "ele", "Emergência: ela precisa de você agora"), txt(pa) || N(a, "ele", "Ligue para ela."), "emergencia");
    else await enviar(a.ele, `${N(a, "ele", "Ela pediu")}: ${txt(pa)}`, "Abra o Maré para responder.", "pedido");
  }
  const da = a.doEle || {}, db_ = b.doEle || {};
  // resposta dele: para ela
  if (da.visto && da.visto.em && (!db_.visto || db_.visto.em !== da.visto.em))
    await enviar(a.ela, `${N(a, "ela", "Ele respondeu")}: ${txt(da.visto)}`, pa && pa.txt ? `Sobre o seu pedido: ${txt(pa)}` : "Abra o Maré para ver.", "resposta");
  // recado dele: para ela
  if (da.recado && da.recado.em && (!db_.recado || db_.recado.em !== da.recado.em))
    await enviar(a.ela, N(a, "ela", "Recado dele"), txt(da.recado), "recado");
});
