import 'dotenv/config';
import makeWASocket, { 
    useMultiFileAuthState, 
    DisconnectReason, 
    fetchLatestWaWebVersion,
    Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import express from 'express';
import fs from 'fs';

// 1. SERVIDOR WEB PARA O RENDER NÃO DORMIR
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
    res.send('Bot da Van está online! 🚐');
});

app.listen(PORT, () => {
    console.log(`Servidor rodando na porta ${PORT}`);
});

// 🔒 2. IDs DE SEGURANÇA
const GRUPO_VAN_ID = process.env.GRUPO_VAN_ID;

const NUMEROS_AUTORIZADOS = [
    process.env.MEU_ID,
    process.env.MEU_NUMERO,
    process.env.MOTORISTA_ID,
    process.env.MOTORISTA_NUMERO,
    process.env.MEU_ID_SEC,
    process.env.MEU_NUMERO_SEC
];

// 3. VARIÁVEIS GLOBAIS DA VAN
let tituloLista = "*LISTA*";
let listaEstudantes = []; 
let backupLista = null; // {titulo, lista} guardado antes de limpar / reabrir a lista
let reconexaoTentativa = 0;
let reconexaoAgendada = false;

const agendarReconexao = (motivo) => {
    if (reconexaoAgendada) return;
    reconexaoAgendada = true;
    reconexaoTentativa += 1;
    const atraso = Math.min(5000 * (2 ** (reconexaoTentativa - 1)), 5 * 60 * 1000);
    console.log(`🔄 Nova tentativa em ${Math.round(atraso / 1000)}s (${motivo}; tentativa ${reconexaoTentativa}).`);
    setTimeout(() => {
        reconexaoAgendada = false;
        conectarAoWhatsapp().catch((err) => {
            console.error('Falha ao iniciar conexão do WhatsApp:', err);
            agendarReconexao('erro ao inicializar');
        });
    }, atraso);
};

const semAcento = (str) => str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// ---------- VERSÃO DO WHATSAPP WEB ----------
// Nunca usar a versão embutida no Baileys (2.3000.1043857760): o WhatsApp a rejeita com 405 desde 01/12/2026.
const ARQUIVO_VERSAO = './wa_version_cache.json';
const VALIDADE_CACHE_MS = 6 * 60 * 60 * 1000; // 6h sem consultar o sw.js (evita o 429)

const parseVersao = (txt) => {
    const p = String(txt || '').split(/[.,\s]+/).filter(Boolean).map(Number);
    return p.length === 3 && p.every(Number.isInteger) ? p : null;
};
// No Render: WA_VERSION=2,3000,1056953967
const VERSAO_FIXA = parseVersao(process.env.WA_VERSION);

const lerCacheVersao = () => {
    try {
        const c = JSON.parse(fs.readFileSync(ARQUIVO_VERSAO, 'utf-8'));
        const version = parseVersao(c.version?.join('.'));
        return version ? { version, em: Number(c.em) || 0 } : null;
    } catch { return null; }
};
const salvarCacheVersao = (version, em = Date.now()) => {
    try { fs.writeFileSync(ARQUIVO_VERSAO, JSON.stringify({ version, em })); } catch {}
};

async function obterVersaoWa() {
    const cache = lerCacheVersao();

    // 1) Versão que funcionou recentemente: nem toca no sw.js
    if (cache && Date.now() - cache.em < VALIDADE_CACHE_MS) {
        return { version: cache.version, origem: 'cache recente' };
    }

    // 2) Versão ao vivo (sw.js)
    const r = await fetchLatestWaWebVersion({
        headers: {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9'
        }
    });
    if (r.isLatest) return { version: r.version, origem: 'ao vivo' };
    console.log('⚠️ Não consegui a versão ao vivo:', r.error?.message || 'sem detalhe');

    // 3) Reserva: a mais nova entre a última que funcionou e a fixada no Render
    const candidatas = [cache?.version, VERSAO_FIXA].filter(Boolean);
    if (candidatas.length) {
        candidatas.sort((a, b) => b[2] - a[2]);
        return { version: candidatas[0], origem: 'reserva (cache/WA_VERSION)' };
    }

    throw new Error('Sem versão válida do WhatsApp Web. Defina WA_VERSION no Render (ex: 2,3000,1056953967).');
}
// --------------------------------------------

async function conectarAoWhatsapp() {
    const { state, saveCreds } = await useMultiFileAuthState('pasta_sessao');
    const { version, origem } = await obterVersaoWa();
    console.log(`🌐 Versão do WhatsApp Web: ${version.join('.')} (${origem})`);

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false
    });

    // 🔑 PAREAMENTO POR CÓDIGO DE 8 DÍGITOS
    const numeroBot = process.env.NUMERO_BOT?.replace(/\D/g, '');
    if (!sock.authState.creds.registered) {
        if (!numeroBot) {
            console.log('❌ ERRO: Adicione a variável NUMERO_BOT no Render/env (ex: 5587999999999)');
        } else {
            setTimeout(async () => {
                try {
                    const code = await sock.requestPairingCode(numeroBot);
                    console.log(`\n========================================`);
                    console.log(`🔑 CÓDIGO DE PAREAMENTO: ${code}`);
                    console.log(`========================================\n`);
                } catch (err) {
                    console.log('Erro ao gerar código de pareamento:', err.message);
                }
            }, 4000);
        }
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            reconexaoTentativa = 0;
            salvarCacheVersao(version);
            console.log('✅ Bot conectado com sucesso!');
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const mensagemErro = lastDisconnect?.error?.message || 'Sem detalhe';
            console.log(`⚠️ Queda (${statusCode}): ${mensagemErro}`);

            if (statusCode === 405) {
                // Versão rejeitada: força nova consulta ao vivo na próxima tentativa
                salvarCacheVersao(version, 0);
                console.error(`❌ 405: o WhatsApp rejeitou a versão ${version.join('.')}. Atualize WA_VERSION no Render se persistir.`);
            }

            if (statusCode === DisconnectReason.loggedOut) {
                console.error('Sessão encerrada pelo WhatsApp. É necessário vincular o aparelho novamente.');
            } else {
                agendarReconexao(`queda ${statusCode ?? 'sem código'}`);
            }
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        for (const msg of m.messages) {
            if (!msg.message) continue;

            const chatId = msg.key.remoteJid;
            console.log("📢 MENSAGEM RECEBIDA DO ID:", chatId);

            let numeroRemetente = msg.key.participant || msg.key.remoteJid;

            if (msg.key.fromMe) {
                numeroRemetente = sock.user.id;
            }

            numeroRemetente = numeroRemetente.replace(/:[0-9]+/, '');
            console.log("👤 REMETENTE EXATO:", numeroRemetente);


            // 🛡️ A TRAVA DO GRUPO OFICIAL
            if (chatId !== GRUPO_VAN_ID) continue;


            const conteudoMsg = msg.message?.ephemeralMessage?.message 
                || msg.message?.viewOnceMessage?.message 
                || msg.message;

            const texto = conteudoMsg?.conversation || conteudoMsg?.extendedTextMessage?.text;
            if (!texto) continue;

            const comando = texto.trim();

            // ℹ️ 1. COMANDO DE AJUDA / MANUAL
            if (comando.toLowerCase() === '!ajuda' || comando.toLowerCase() === '!comandos') {
                const textoAjuda = `🤖 *MANUAL DA VAN* 🚐\n\n` +
                    `Veja como usar a lista automática:\n\n` +
                    `📋 *ABRIR A LISTA (Motorista)*\n` +
                    `Basta digitar apenas a palavra *Lista*.\n` +
                    `_(A data do dia será colocada automaticamente!)_\n\n` +
                    `➕ *ENTRAR NA VAN*\n` +
                    `Use *+* e seu nome (pode colocar o local de embarque ou ida/volta).\n` +
                    `Ex: _+João (Centro)_ ou _+Maria (ida)_\n` +
                    `Para vários de uma vez, um por linha:\n_+Anna_\n_+Pedro_\n\n` +
                    `➖ *SAIR DA VAN*\n` +
                    `Use *-* e o seu *número* na lista ou nome.\n` +
                    `Ex: _-2_ ou _-João_\n` +
                    `Vários de uma vez: _-1 3 5_ ou um por linha (numeração atual).\n\n` +
                    `🧹 *LIMPAR / DESFAZER (Motorista)*\n` +
                    `*!limpar* esvazia a lista e *!desfazer* traz ela de volta.\n\n` +
                    `✅ *TÔ PRONTO!*\n` +
                    `Mande um *✅* com o seu *número* na lista ou nome.\n` +
                    `Ex: _✅ 2_ ou _Maria ✅_\n` +
                    `Também aceita vários: _✅ 1 3 5_ ou um por linha.`;
                    
                await sock.sendMessage(chatId, { text: textoAjuda });
                continue;
            }

            // 🧹 COMANDO PARA LIMPAR TUDO (só autorizados)
            if (comando.toLowerCase() === '!limpar') {
                if (!NUMEROS_AUTORIZADOS.includes(numeroRemetente)) continue;
                if (listaEstudantes.length === 0) continue;

                guardarBackup();
                listaEstudantes = [];
                await sock.sendMessage(chatId, {
                    text: `${tituloLista} 🚐\n\n_(Lista limpa. Foi sem querer? Digite *!desfazer*)_`
                });
                continue;
            }

            // ↩️ COMANDO PARA DESFAZER A LIMPEZA (só autorizados)
            if (comando.toLowerCase() === '!desfazer') {
                if (!NUMEROS_AUTORIZADOS.includes(numeroRemetente)) continue;
                if (!backupLista) {
                    await sock.sendMessage(chatId, { text: '_Não há nada para desfazer._' });
                    continue;
                }

                // Junta o que foi guardado com quem entrou depois da limpeza
                const recuperada = backupLista.lista.map(e => ({ ...e }));
                for (const atual of listaEstudantes) {
                    const existente = recuperada.find(e => nomeBase(e.textoOriginal) === nomeBase(atual.textoOriginal));
                    if (existente) {
                        existente.textoOriginal = atual.textoOriginal;
                        existente.pronto = existente.pronto || atual.pronto;
                    } else {
                        recuperada.push(atual);
                    }
                }
                tituloLista = backupLista.titulo;
                listaEstudantes = recuperada;
                backupLista = null;
                ordenarLista();
                await enviarLista(sock, chatId);
                continue;
            }

            // 🟢 2. O GATILHO DO MOTORISTA
            if (comando.toLowerCase().startsWith('lista')) {
                if (!NUMEROS_AUTORIZADOS.includes(numeroRemetente)) {
                    continue; 
                }

                const hoje = new Date();
                const dataFormatada = hoje.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });

                guardarBackup();
                tituloLista = `*LISTA (${dataFormatada})*`; 
                listaEstudantes = [];
                await enviarLista(sock, chatId);
                continue; 
            }

            // 🔵 3. COMANDO PARA ADICIONAR
            if (comando.startsWith('+')) {
                // Aceita um ou vários nomes, um por linha: "+Anna\n+Pedro\n+João"
                const nomes = comando
                    .split(/\r?\n/)
                    .map(l => l.trim())
                    .filter(l => l.startsWith('+'))
                    .flatMap(l => l.split('+'))   // também aceita "+Anna+Pedro+João" na mesma linha
                    .map(n => n.trim())
                    .filter(n => n !== '');

                let mudou = false;
                for (const nome of nomes) {
                    const existente = listaEstudantes.find(e => nomeBase(e.textoOriginal) === nomeBase(nome));
                    if (!existente) {
                        listaEstudantes.push({ textoOriginal: nome, pronto: false });
                        mudou = true;
                    } else if (existente.textoOriginal.toLowerCase() !== nome.toLowerCase()) {
                        // Mesma pessoa mudando ida/volta: atualiza a linha, mantendo posição e ✅
                        existente.textoOriginal = nome;
                        mudou = true;
                    }
                }

                if (mudou) {
                    ordenarLista();
                    await enviarLista(sock, chatId);
                }
                continue;
            }

            // 🔴 4. COMANDO PARA REMOVER (um ou vários, um por linha: "-1\n-Maria")
            if (comando.startsWith('-')) {
                const argumentos = comando
                    .split(/\r?\n/)
                    .map(l => l.trim())
                    .filter(l => l.startsWith('-'))
                    .map(l => semAcento(l.substring(1).trim().toLowerCase()))
                    .filter(a => a !== '')
                    .flatMap(expandirNumeros);   // "-1 3 5" ou "-1,3,5"

                // Resolve tudo contra a lista ORIGINAL, antes de remover, para os números não "andarem"
                const alvos = new Set();
                for (const arg of argumentos) {
                    const alvo = resolverEstudante(arg);
                    if (alvo) alvos.add(alvo);
                }

                if (alvos.size > 0) {
                    listaEstudantes = listaEstudantes.filter(e => !alvos.has(e));
                    await enviarLista(sock, chatId);
                }
                continue;
            }

            // ✅ 5. COMANDO DE PRONTO (um ou vários, um por linha: "✅ 1\n✅ Maria")
            const emojisPronto = ['✅', '✔️', '☑️'];
            const linhasPronto = comando
                .split(/\r?\n/)
                .filter(l => emojisPronto.some(emoji => l.includes(emoji)));

            if (linhasPronto.length > 0) {
                const alvos = new Set();
                for (const linha of linhasPronto) {
                    let arg = linha;
                    emojisPronto.forEach(emoji => { arg = arg.replaceAll(emoji, ''); });
                    arg = semAcento(arg.replace(/[\uFE0F\u200B]/g, '').trim().toLowerCase());
                    if (arg === '') continue;

                    for (const parte of expandirNumeros(arg)) {   // "✅ 1 3 5" ou "✅ 1,3,5"
                        const alvo = resolverEstudante(parte);
                        if (alvo) alvos.add(alvo);
                    }
                }

                if (alvos.size > 0) {
                    alvos.forEach(e => { e.pronto = !e.pronto; });
                    await enviarLista(sock, chatId);
                }
            }
        }
    });
}

// Ordem alfabética (ignora acentos e maiúsculas); quem já tem ✅ mantém a marca
function ordenarLista() {
    listaEstudantes.sort((a, b) =>
        a.textoOriginal.localeCompare(b.textoOriginal, 'pt-BR', { sensitivity: 'base' }));
}

// Guarda uma cópia da lista atual para o !desfazer (só se houver alguém nela)
function guardarBackup() {
    if (listaEstudantes.length === 0) return;
    backupLista = {
        titulo: tituloLista,
        lista: listaEstudantes.map(e => ({ ...e }))
    };
}

// Nome sem a marcação final de "ida" / "volta" (ou "(ida)" / "(volta)"), para saber se é a mesma pessoa
function nomeBase(texto) {
    return semAcento(texto.toLowerCase())
        .replace(/\s*\(?\s*(ida|volta)\s*\)?\s*$/, '')
        .trim();
}

// "1 3 5" ou "1,3,5" -> ["1","3","5"]; qualquer outra coisa (nome) fica como está
function expandirNumeros(arg) {
    return /^\d+([\s,]+\d+)*$/.test(arg) ? arg.split(/[\s,]+/) : [arg];
}

// Acha um estudante por número da lista ("2") ou por nome (igual ou começando com o texto)
function resolverEstudante(argLimpo) {
    if (!isNaN(argLimpo)) {
        const indexReal = parseInt(argLimpo) - 1;
        return (indexReal >= 0 && indexReal < listaEstudantes.length) ? listaEstudantes[indexReal] : null;
    }
    return listaEstudantes.find(e => {
        const txtLimpo = semAcento(e.textoOriginal.toLowerCase());
        return txtLimpo === argLimpo || txtLimpo.startsWith(argLimpo);
    }) || null;
}

async function enviarLista(sock, chatId) {
    if (listaEstudantes.length === 0) {
        await sock.sendMessage(chatId, { text: `${tituloLista} 🚐\n\n_(Ainda não há passageiros)_` });
        return;
    }

    let textoLista = `${tituloLista} 🚐\n\n`;
    
    listaEstudantes.forEach((estudante, index) => {
        textoLista += `${index + 1}. ${estudante.textoOriginal}${estudante.pronto ? ' ✅' : ''}\n`;
    });

    await sock.sendMessage(chatId, { text: textoLista });
}

conectarAoWhatsapp().catch((err) => {
    console.error('Falha ao iniciar conexão do WhatsApp:', err);
    agendarReconexao('erro ao inicializar');
});