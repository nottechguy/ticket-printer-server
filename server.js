require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Mutex } = require('async-mutex');
const printer = require('./printer');

const app = express();
const port = process.env.PORT || 8080;
const apiToken = process.env.API_TOKEN;

const printMutex = new Mutex();

app.use(cors());
app.use(express.json());

// Token Authentication Middleware
app.use((req, res, next) => {
    const authHeader = req.headers.authorization;
    if (apiToken && authHeader !== `Bearer ${apiToken}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
});

app.post('/print', async (req, res) => {
    const receiptData = req.body;

    if (!receiptData.business || !receiptData.order || !receiptData.order.items) {
        return res.status(400).json({ error: 'Invalid receipt payload structure' });
    }

    const release = await printMutex.acquire();

    try {
        await printer.printReceipt(receiptData);
        res.status(200).json({ status: 'success', message: 'Receipt printed successfully' });
    } catch (error) {
        console.error('Print Failure:', error.message);
        
        let statusCode = 500;
        if (error.message.includes('disconnected') || error.message.includes('ENODEV')) statusCode = 503;
        if (error.message.includes('Permission denied')) statusCode = 403;
        if (error.message.includes('busy')) statusCode = 409;
        
        res.status(statusCode).json({
            status: 'error',
            error: error.message
        });
    } finally {
        release();
    }
});

app.listen(port, () => {
    console.log(`Print server running on port ${port}`);
    console.log(`Device target: ${process.env.PRINTER_DEVICE || '/dev/qian-thermal'}`);
});