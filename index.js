import 'dotenv/config';
import makeWASocket, { 
    useMultiFileAuthState, 
    DisconnectReason, 
    fetchLatestWaWebVersion,
    Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import express from 'express';

// 1. SERVIDOR WEB PARA O RENDER NÃO DORMIR + ROTA DE QR CODE
const app = express();
const PORT = process.env.PORT || 3000;
let qrAtual = null;
let botConectado = false;

app.get('/', (req, res) => {
    if (botConectado) {
        return res.send('<h1>Bot da Van está online! 🚐✅</h1>');
    }
    res.send('<h1>Bot aguardando conexão...</h1><p>Acesse <a href="/qr">/qr</a> para escanear o código.</p>');
});

// Rota visual para escanear o QR Code sem distorção de fonte do Render
app.get('/qr', (req, res) => {
    if (botConectado) {
        return res.send('<h1>✅ Bot já está conectado! Não precisa escanear.</h1>');
    }
    if (!qrAtual) {
        return res.send('<h1>⏳ Gerando QR Code... Atualize a página em 5 segundos.</h1><script>setTimeout(()=>location.reload(), 5000)</script>');
    }
    const qrUrl = `https://qrserver.com{encodeURIComponent(qrAtual)}`;
    res.send(`
        <div style="font-family: sans-serif; text-align: center; margin-top: 40px;">
            <h2>📲 Escaneie no WhatsApp (Aparelhos Conectados)</h2>
            <img src="${qrUrl}" alt="QR Code WhatsApp" style="border: 10px solid #fff; box-shadow: 0 0 10px rgba(0,0,0,0.2);" />
            <p>A página atualiza sozinha a cada 15 segundos.</p>
            <script>setTimeout(()=>location.reload(), 15000)</script>
        </div>
    `);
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

const semAcento = (str) => str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

async function conectarAoWhatsapp() {
    const { state, saveCreds } = await useMultiFileAuthState('pasta_sessao');
    const { version, isLatest } = await fetchLatestWaWebVersion();
    console.log('Versão detectada:', version, 'É a mais recente?', isLatest);

    const sock = makeWASocket({
        version: isLatest ? version : [2, 3000, 1034074495],
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Desktop'),
        syncFullHistory: false
    });

    // 📱 OPÇÃO DE PAREAMENTO POR CÓDIGO DE 8 DÍGITOS (Se BOT_NUMERO estiver no .env/Render)
    const numeroBot = process.env.BOT_NUMERO?.replace(/\D/g, '');
    if (numeroBot && !sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(numeroBot);
                console.log(`\n🔑 CÓDIGO DE PAREAMENTO (8 DÍGITOS): ${code}\n`);
            } catch (err) {
                console.log('Erro ao gerar código de pareamento:', err.message);
            }
        }, 4000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            qrAtual = qr;
            botConectado = false;
            console.log('\n📲 QR Code gerado! Acesse a rota /qr do seu site no Render ou escaneie abaixo:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'open') {
            qrAtual = null;
            botConectado = true;
            console.log('✅ Bot conectado com sucesso!');
        }

        if (connection === 'close') {
            botConectado = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const mensagemErro = lastDisconnect?.error?.message || 'Sem detalhe';
            console.log(`⚠️ Queda (${statusCode}): ${mensagemErro}`);

            if (statusCode !== DisconnectReason.loggedOut) {
                setTimeout(conectarAoWhatsapp, 8000);
            }
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        for (const msg of m.messages) {
            if (!msg.message) continue;

            const chatId = msg.key.remoteJid;

            // 🛡️ A TRAVA DO GRUPO OFICIAL
            if (chatId !== GRUPO_VAN_ID) continue;

            let numeroRemetente = msg.key.participant || msg.key.remoteJid;

            if (msg.key.fromMe) {
                numeroRemetente = sock.user.id;
            }

            numeroRemetente = numeroRemetente.replace(/:[0-9]+/, '');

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

conectarAoWhatsapp();
