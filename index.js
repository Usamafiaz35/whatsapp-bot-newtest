const {
    default: makeWASocket,
    DisconnectReason,
    useMultiFileAuthState,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys')
const { Boom } = require('@hapi/boom')
const qrcode = require('qrcode')
const express = require('express')
const pino = require('pino')

const N8N_WEBHOOK_URL = 'https://whatsappbot-new-only-msg-langgraph-6dgk.onrender.com/webhook/whatsapp'
const PORT = process.env.PORT || 3000

// Agar Render par Persistent Disk lagayen to AUTH_DIR=/var/data/auth_info set karein
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info'

let globalSock = null
let currentQR = null
let connectionStatus = 'Connecting...'
let reconnectTimer = null

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)

    // FIX 1: WhatsApp ka latest web version lein (405 / Connection Failure se bachata hai)
    const { version, isLatest } = await fetchLatestBaileysVersion()
    console.log(`Using WA version ${version.join('.')}, isLatest: ${isLatest}`)

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }), // logs saaf rakhne ke liye
        browser: ['Ubuntu', 'Chrome', '22.04.4'],
        markOnlineOnConnect: false
    })

    globalSock = sock

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update

        if (qr) {
            currentQR = qr
            connectionStatus = 'Waiting for QR scan'
            console.log('QR code generated. Open the web page to scan it.')
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error instanceof Boom)
                ? lastDisconnect.error.output?.statusCode
                : undefined

            const loggedOut = statusCode === DisconnectReason.loggedOut
            connectionStatus = 'Disconnected'
            console.log('Connection closed. Code:', statusCode, '| Reconnecting:', !loggedOut)

            if (!loggedOut) {
                // FIX 2: Delay ke saath reconnect (pehle yeh foran loop mein chal raha tha)
                // Aur purana socket band kar dein taake listeners jama na hon
                try { sock.ev.removeAllListeners() } catch (e) {}
                if (reconnectTimer) clearTimeout(reconnectTimer)
                reconnectTimer = setTimeout(() => {
                    startBot().catch((err) => console.log('startBot error:', err.message))
                }, 10000)
            } else {
                console.log('Logged out. Delete the auth folder and scan the QR code again.')
            }
        } else if (connection === 'open') {
            currentQR = null
            connectionStatus = 'Connected'
            console.log('WhatsApp connected successfully!')
        }
    })

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0]
        if (!msg.message || msg.key.fromMe) return

        if (msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid?.endsWith('@broadcast')) return

        const messageText =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            ''

        const payload = {
            from: msg.key.remoteJid,
            senderName: msg.pushName || '',
            messageText: messageText,
            timestamp: msg.messageTimestamp,
            rawMessage: msg
        }

        console.log('New message received, forwarding to n8n:', messageText)

        try {
            const response = await fetch(N8N_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            })
            console.log('Forwarded to n8n, status:', response.status)
        } catch (error) {
            console.log('Error forwarding to n8n:', error.message)
        }
    })
}

startBot().catch((err) => console.log('startBot error:', err.message))

// ===== Web server: QR display page + send endpoint =====
const app = express()
app.use(express.json())

// Home page: shows QR code to scan, or connection status
app.get('/', async (req, res) => {
    if (connectionStatus === 'Connected') {
        return res.send(`
            <html>
                <head><title>WhatsApp Bot Status</title></head>
                <body style="font-family: sans-serif; text-align: center; margin-top: 100px;">
                    <h1 style="color: green;">✅ WhatsApp is Connected</h1>
                    <p>The bot is running and listening for messages.</p>
                </body>
            </html>
        `)
    }

    if (currentQR) {
        const qrImageDataUrl = await qrcode.toDataURL(currentQR)
        return res.send(`
            <html>
                <head>
                    <title>Scan QR Code</title>
                    <meta http-equiv="refresh" content="20">
                </head>
                <body style="font-family: sans-serif; text-align: center; margin-top: 50px;">
                    <h1>Scan this QR code with WhatsApp</h1>
                    <p>WhatsApp > Linked Devices > Link a Device</p>
                    <img src="${qrImageDataUrl}" width="300" height="300" />
                    <p style="color: gray;">This page refreshes automatically every 20 seconds.</p>
                </body>
            </html>
        `)
    }

    res.send(`
        <html>
            <head><meta http-equiv="refresh" content="5"></head>
            <body style="font-family: sans-serif; text-align: center; margin-top: 100px;">
                <h1>Loading...</h1>
                <p>Status: ${connectionStatus}</p>
            </body>
        </html>
    `)
})

// Endpoint that n8n calls to send a reply message
app.post('/send', async (req, res) => {
    const { to, message } = req.body

    if (!to || !message) {
        return res.status(400).json({ error: 'Both "to" and "message" fields are required' })
    }

    // FIX 3: Agar WhatsApp connected nahi to crash ke bajaye saaf error dein
    if (!globalSock || connectionStatus !== 'Connected') {
        return res.status(503).json({ error: 'WhatsApp is not connected yet' })
    }

    try {
        await globalSock.sendMessage(to, { text: message })
        console.log('Reply sent to:', to)
        res.json({ success: true })
    } catch (error) {
        console.log('Error sending reply:', error.message)
        res.status(500).json({ error: error.message })
    }
})

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`)
})
