import 'dotenv/config';
import makeWASocket, { 
    useMultiFileAuthState, 
    DisconnectReason, 
    fetchLatestWaWebVersion,
    Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import express from 'express';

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

async function conectarAoWhatsapp() {
    const { state, saveCreds } = await useMultiFileAuthState('pasta_sessao');
    const { version, isLatest, error: erroVersao } = await fetchLatestWaWebVersion({
        headers: {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9',
            'cache-control': 'no-cache',
            'sec-ch-ua': '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Linux"',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'upgrade-insecure-requests': '1'
        }
    });
    console.log('Versão detectada:', version, 'É a mais recente?', isLatest);

    // Não use versão fixa antiga: o WhatsApp rejeita o handshake com 405.
    if (!isLatest) {
        const detalhe = erroVersao?.message || 'O WhatsApp não retornou client_revision válido.';
        throw new Error(`Não foi possível obter a versão atual do WhatsApp Web (${detalhe}); conexão adiada.`);
    }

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
            console.log('✅ Bot conectado com sucesso!');
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const mensagemErro = lastDisconnect?.error?.message || 'Sem detalhe';
            console.log(`⚠️ Queda (${statusCode}): ${mensagemErro}`);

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
                    `Ex: _+João (Centro)_ ou _+Maria (ida)_\n\n` +
                    `➖ *SAIR DA VAN*\n` +
                    `Use *-* e o seu *número* na lista ou nome.\n` +
                    `Ex: _-2_ ou _-João_\n\n` +
                    `✅ *TÔ PRONTO!*\n` +
                    `Mande um *✅* com o seu *número* na lista ou nome.\n` +
                    `Ex: _✅ 2_ ou _Maria ✅_`;
                    
                await sock.sendMessage(chatId, { text: textoAjuda });
                continue;
            }

            // 🟢 2. O GATILHO DO MOTORISTA
            if (comando.toLowerCase().startsWith('lista')) {
                if (!NUMEROS_AUTORIZADOS.includes(numeroRemetente)) {
                    continue; 
                }

                const hoje = new Date();
                const dataFormatada = hoje.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });

                tituloLista = `*LISTA (${dataFormatada})*`; 
                listaEstudantes = [];
                await enviarLista(sock, chatId);
                continue; 
            }

            // 🔵 3. COMANDO PARA ADICIONAR
            if (comando.startsWith('+')) {
                const textoAluno = comando.substring(1).trim(); 
                if (textoAluno === '') continue;

                if (!listaEstudantes.some(e => e.textoOriginal.toLowerCase() === textoAluno.toLowerCase())) {
                    listaEstudantes.push({ textoOriginal: textoAluno, pronto: false });
                    await enviarLista(sock, chatId);
                }
                continue;
            }

            // 🔴 4. COMANDO PARA REMOVER
            if (comando.startsWith('-')) {
                const argLimpo = semAcento(comando.substring(1).trim().toLowerCase());
                if (argLimpo === '') continue;

                const tamanhoAntigo = listaEstudantes.length;

                if (!isNaN(argLimpo)) {
                    const indexReal = parseInt(argLimpo) - 1; 
                    if (indexReal >= 0 && indexReal < listaEstudantes.length) {
                        listaEstudantes.splice(indexReal, 1); 
                    }
                } else {
                    const indexEncontrado = listaEstudantes.findIndex(e => {
                        const txtLimpo = semAcento(e.textoOriginal.toLowerCase());
                        return txtLimpo === argLimpo || txtLimpo.startsWith(argLimpo);
                    });

                    if (indexEncontrado !== -1) {
                        listaEstudantes.splice(indexEncontrado, 1);
                    }
                }
                
                if (listaEstudantes.length !== tamanhoAntigo) {
                    await enviarLista(sock, chatId);
                }
                continue;
            }

            // ✅ 5. COMANDO DE PRONTO
            const emojisPronto = ['✅', '✔️', '☑️'];
            const temEmojiPronto = emojisPronto.some(emoji => comando.includes(emoji));

            if (temEmojiPronto) {
                let arg = comando;
                emojisPronto.forEach(emoji => { arg = arg.replaceAll(emoji, ''); });
                arg = arg.replace(/[\uFE0F\u200B]/g, '').trim().toLowerCase();
                
                const argLimpo = semAcento(arg);
                if (argLimpo === '') continue;

                let estudante = null;

                if (!isNaN(argLimpo)) {
                    const indexReal = parseInt(argLimpo) - 1;
                    if (indexReal >= 0 && indexReal < listaEstudantes.length) {
                        estudante = listaEstudantes[indexReal];
                    }
                } else {
                    estudante = listaEstudantes.find(e => {
                        const txtLimpo = semAcento(e.textoOriginal.toLowerCase());
                        return txtLimpo === argLimpo || txtLimpo.startsWith(argLimpo);
                    });
                }
                
                if (estudante) {
                    estudante.pronto = !estudante.pronto;
                    await enviarLista(sock, chatId);
                }
            }
        }
    });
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
