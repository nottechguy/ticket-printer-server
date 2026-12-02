'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');

const iconv = require('iconv-lite');
const sharp = require('sharp');

/*
|--------------------------------------------------------------------------
| Environment helpers
|--------------------------------------------------------------------------
*/

function numberEnv(name, fallback) {
    const value = process.env[name];

    if (
        value === undefined ||
        value === null ||
        value === ''
    ) {
        return fallback;
    }

    const numeric = Number(value);

    return Number.isFinite(numeric)
        ? numeric
        : fallback;
}

function booleanEnv(name, fallback = false) {
    const value = process.env[name];

    if (value === undefined) {
        return fallback;
    }

    return [
        '1',
        'true',
        'yes',
        'on',
    ].includes(
        String(value).trim().toLowerCase()
    );
}

/*
|--------------------------------------------------------------------------
| Printer configuration
|--------------------------------------------------------------------------
*/

const CONFIG = Object.freeze({
    device:
        process.env.PRINTER_DEVICE ||
        '/dev/sicar-ticket',

    transport:
        process.env.PRINTER_TRANSPORT ||
        'direct',

    encoding:
        process.env.PRINTER_ENCODING ||
        'cp850',

    codepage:
        numberEnv(
            'PRINTER_CODEPAGE',
            2
        ),

    paperWidthMm:
        numberEnv(
            'PRINTER_PAPER_WIDTH_MM',
            80
        ),

    paperWidthDots:
        numberEnv(
            'PRINTER_PAPER_WIDTH_DOTS',
            576
        ),

    fontCharWidthDots:
        numberEnv(
            'PRINTER_FONT_CHAR_WIDTH_DOTS',
            12
        ),

    configuredReceiptWidth:
        numberEnv(
            'PRINTER_RECEIPT_WIDTH',
            0
        ),

    logoPath:
        process.env.PRINTER_LOGO_PATH
            ? path.resolve(
                process.env.PRINTER_LOGO_PATH
            )
            : path.join(
                __dirname,
                'assets',
                'logo.png'
            ),

    logoMaxWidth:
        numberEnv(
            'PRINTER_LOGO_MAX_WIDTH',
            0
        ),

    logoMaxHeight:
        numberEnv(
            'PRINTER_LOGO_MAX_HEIGHT',
            180
        ),

    logoThreshold:
        numberEnv(
            'PRINTER_LOGO_THRESHOLD',
            180
        ),

    autoCut:
        booleanEnv(
            'PRINTER_AUTO_CUT',
            true
        ),

    cutMode:
        process.env.PRINTER_CUT_MODE ||
        'partial',

    cutFeedLines:
        numberEnv(
            'PRINTER_CUT_FEED_LINES',
            3
        ),
});

const logoRasterCache = new Map();

/*
|--------------------------------------------------------------------------
| Paper profile
|--------------------------------------------------------------------------
*/

function resolvePaperProfile(overrides = {}) {
    const widthMm =
        Number(
            overrides.widthMm ??
            CONFIG.paperWidthMm
        );

    const widthDots =
        Number(
            overrides.widthDots ??
            CONFIG.paperWidthDots
        );

    const charWidthDots =
        Number(
            overrides.charWidthDots ??
            CONFIG.fontCharWidthDots
        );

    let receiptWidth =
        Number(
            overrides.receiptWidth ??
            CONFIG.configuredReceiptWidth
        );

    if (
        !Number.isFinite(receiptWidth) ||
        receiptWidth <= 0
    ) {
        receiptWidth =
            Math.floor(
                widthDots /
                charWidthDots
            );
    }

    let logoMaxWidth =
        Number(
            overrides.logoMaxWidth ??
            CONFIG.logoMaxWidth
        );

    if (
        !Number.isFinite(logoMaxWidth) ||
        logoMaxWidth <= 0
    ) {
        logoMaxWidth =
            Math.round(
                widthDots * 0.625
            );
    }

    const logoMaxHeight =
        Number(
            overrides.logoMaxHeight ??
            CONFIG.logoMaxHeight
        );

    if (
        !Number.isFinite(widthDots) ||
        widthDots <= 0
    ) {
        throw new TypeError(
            'Paper width in dots must be positive'
        );
    }

    if (
        !Number.isFinite(receiptWidth) ||
        receiptWidth <= 0
    ) {
        throw new TypeError(
            'Receipt width must be positive'
        );
    }

    return Object.freeze({
        widthMm,
        widthDots,
        receiptWidth,

        charWidthDots,

        logoMaxWidth:
            Math.min(
                logoMaxWidth,
                widthDots
            ),

        logoMaxHeight,
    });
}

/*
|--------------------------------------------------------------------------
| ESC/POS
|--------------------------------------------------------------------------
*/

const ESC_POS = Object.freeze({
    initialize:
        Buffer.from([
            0x1b,
            0x40,
        ]),

    alignLeft:
        Buffer.from([
            0x1b,
            0x61,
            0x00,
        ]),

    alignCenter:
        Buffer.from([
            0x1b,
            0x61,
            0x01,
        ]),

    alignRight:
        Buffer.from([
            0x1b,
            0x61,
            0x02,
        ]),

    fontA:
        Buffer.from([
            0x1b,
            0x4d,
            0x00,
        ]),

    boldOn:
        Buffer.from([
            0x1b,
            0x45,
            0x01,
        ]),

    boldOff:
        Buffer.from([
            0x1b,
            0x45,
            0x00,
        ]),

    normalSize:
        Buffer.from([
            0x1d,
            0x21,
            0x00,
        ]),

    doubleHeight:
        Buffer.from([
            0x1d,
            0x21,
            0x10,
        ]),
});

function selectCodepageCommand(
    codepage = CONFIG.codepage
) {
    return Buffer.from([
        0x1b,
        0x74,
        Math.max(
            0,
            Math.min(
                255,
                Math.floor(
                    codepage
                )
            )
        ),
    ]);
}

function feedLinesCommand(
    count
) {
    return Buffer.from([
        0x1b,
        0x64,
        Math.max(
            0,
            Math.min(
                255,
                Math.floor(
                    Number(count) || 0
                )
            )
        ),
    ]);
}

function cutCommand() {
    if (!CONFIG.autoCut) {
        return null;
    }

    const mode =
        CONFIG.cutMode
            .toLowerCase() ===
            'full'
            ? 0x00
            : 0x01;

    return Buffer.from([
        0x1d,
        0x56,
        mode,
    ]);
}

/*
|--------------------------------------------------------------------------
| Text helpers
|--------------------------------------------------------------------------
*/

function encode(value) {
    return iconv.encode(
        String(value),
        CONFIG.encoding
    );
}

function encodedLength(value) {
    return encode(
        value
    ).length;
}

function truncateToWidth(
    value,
    width
) {
    const text =
        String(value);

    let result = '';

    for (
        const character
        of text
    ) {
        const candidate =
            result +
            character;

        if (
            encodedLength(
                candidate
            ) > width
        ) {
            break;
        }

        result =
            candidate;
    }

    return result;
}

function padEndToWidth(
    value,
    width
) {
    const text =
        truncateToWidth(
            value,
            width
        );

    const remaining =
        Math.max(
            0,
            width -
            encodedLength(
                text
            )
        );

    return (
        text +
        ' '.repeat(
            remaining
        )
    );
}

function columns(
    leftValue,
    rightValue,
    width
) {
    const right =
        truncateToWidth(
            rightValue,
            width
        );

    const rightWidth =
        encodedLength(
            right
        );

    if (
        rightWidth >=
        width
    ) {
        return (
            right +
            '\r\n'
        );
    }

    const leftWidth =
        Math.max(
            0,
            width -
            rightWidth -
            1
        );

    const left =
        truncateToWidth(
            leftValue,
            leftWidth
        );

    return (
        padEndToWidth(
            left,
            width -
            rightWidth
        ) +
        right +
        '\r\n'
    );
}

function wrapText(
    value,
    width
) {
    const words =
        String(
            value ?? ''
        )
            .trim()
            .split(
                /\s+/
            )
            .filter(
                Boolean
            );

    if (
        words.length ===
        0
    ) {
        return [
            '',
        ];
    }

    const lines = [];

    let currentLine =
        '';

    for (
        const word
        of words
    ) {
        const candidate =
            currentLine
                ? `${currentLine} ${word}`
                : word;

        if (
            encodedLength(
                candidate
            ) <= width
        ) {
            currentLine =
                candidate;

            continue;
        }

        if (
            currentLine
        ) {
            lines.push(
                currentLine
            );

            currentLine =
                '';
        }

        let remainingWord =
            word;

        while (
            encodedLength(
                remainingWord
            ) > width
        ) {
            const part =
                truncateToWidth(
                    remainingWord,
                    width
                );

            lines.push(
                part
            );

            remainingWord =
                remainingWord.slice(
                    part.length
                );
        }

        currentLine =
            remainingWord;
    }

    if (
        currentLine
    ) {
        lines.push(
            currentLine
        );
    }

    return lines;
}

function encodeLines(
    lines
) {
    return encode(
        lines
            .map(
                line =>
                    `${line}\r\n`
            )
            .join('')
    );
}

function separator(
    width
) {
    return (
        '-'.repeat(
            width
        ) +
        '\r\n'
    );
}

function formatMoney(amount) {
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount)) {
        throw new TypeError(`Invalid monetary amount: ${amount}`);
    }

    return `$${numericAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    })}`;
}

/*
|--------------------------------------------------------------------------
| Logo rasterization
|--------------------------------------------------------------------------
*/

async function buildLogoRaster(
    logoPath,
    paper,
    options = {}
) {
    if (!logoPath) {
        return null;
    }

    try {
        await fs.access(
            logoPath,
            constants.R_OK
        );
    } catch {
        console.warn(
            `Logo not found: ${logoPath}`
        );

        return null;
    }

    const maxWidth =
        Math.min(
            Number(
                options.maxWidth ??
                paper.logoMaxWidth
            ),
            paper.widthDots
        );

    const maxHeight =
        Number(
            options.maxHeight ??
            paper.logoMaxHeight
        );

    const threshold =
        Number(
            options.threshold ??
            CONFIG.logoThreshold
        );

    const {
        data,
        info,
    } =
        await sharp(
            logoPath
        )
            .flatten({
                background:
                    '#ffffff',
            })

            .resize({
                width:
                    Math.max(
                        1,
                        Math.floor(
                            maxWidth
                        )
                    ),

                height:
                    Math.max(
                        1,
                        Math.floor(
                            maxHeight
                        )
                    ),

                fit:
                    'inside',

                withoutEnlargement:
                    true,
            })

            .grayscale()

            .threshold(
                threshold
            )

            .raw()

            .toBuffer({
                resolveWithObject:
                    true,
            });

    const sourceWidth =
        info.width;

    const sourceHeight =
        info.height;

    const sourceChannels =
        info.channels;

    const bytesPerRow =
        Math.ceil(
            paper.widthDots /
            8
        );

    const rasterWidth =
        bytesPerRow * 8;

    const rasterData =
        Buffer.alloc(
            bytesPerRow *
            sourceHeight,

            0x00
        );

    const horizontalOffset =
        Math.max(
            0,
            Math.floor(
                (
                    rasterWidth -
                    sourceWidth
                ) / 2
            )
        );

    for (
        let y = 0;
        y < sourceHeight;
        y += 1
    ) {
        for (
            let x = 0;
            x < sourceWidth;
            x += 1
        ) {
            const sourceIndex =
                (
                    y *
                    sourceWidth +
                    x
                ) *
                sourceChannels;

            const pixel =
                data[
                    sourceIndex
                ];

            if (
                pixel >=
                128
            ) {
                continue;
            }

            const printerX =
                horizontalOffset +
                x;

            const targetIndex =
                y *
                bytesPerRow +
                Math.floor(
                    printerX /
                    8
                );

            const bitMask =
                0x80 >>
                (
                    printerX %
                    8
                );

            rasterData[
                targetIndex
            ] |=
                bitMask;
        }
    }

    const xLow =
        bytesPerRow &
        0xff;

    const xHigh =
        (
            bytesPerRow >>
            8
        ) &
        0xff;

    const yLow =
        sourceHeight &
        0xff;

    const yHigh =
        (
            sourceHeight >>
            8
        ) &
        0xff;

    const commandHeader =
        Buffer.from([
            0x1d,
            0x76,
            0x30,
            0x00,

            xLow,
            xHigh,
            yLow,
            yHigh,
        ]);

    return Buffer.concat([
        commandHeader,
        rasterData,
    ]);
}


async function getCachedLogoRaster(logoPath, paper) {
    if (!logoPath) {
        return null;
    }

    let stat;

    try {
        stat = await fs.stat(logoPath);
    } catch {
        return null;
    }

    const cacheKey = JSON.stringify({
        path: path.resolve(logoPath),
        modified: stat.mtimeMs,
        size: stat.size,
        widthDots: paper.widthDots,
        logoMaxWidth: paper.logoMaxWidth,
        logoMaxHeight: paper.logoMaxHeight,
        threshold: CONFIG.logoThreshold,
    });

    const cached = logoRasterCache.get(cacheKey);

    if (cached) {
        return cached;
    }

    const raster = await buildLogoRaster(logoPath, paper);

    if (raster) {
        if (logoRasterCache.size >= 8) {
            logoRasterCache.clear();
        }

        logoRasterCache.set(cacheKey, raster);
    }

    return raster;
}

/*
|--------------------------------------------------------------------------
| Business header
|--------------------------------------------------------------------------
*/

function buildBusinessHeader(
    business,
    paper
) {
    const width =
        paper.receiptWidth;

    const output = [
        ESC_POS.alignCenter,
    ];

    output.push(
        ESC_POS.boldOn,
        ESC_POS.doubleHeight,

        encodeLines(
            wrapText(
                business.name,
                width
            )
        ),

        ESC_POS.normalSize,
        ESC_POS.boldOff
    );

    // Margin bottom spacing lines for better readability on business name
    output.push(
        encodeLines([
            '',
            ''
        ])
    );

    if (business.legalName &&
        business.legalName !==
            business.name
    ) {
        output.push(
            encodeLines(
                wrapText(
                    business.legalName,
                    width
                )
            )
        );
    }

    if (
        business.rfc
    ) {
        output.push(
            encode(
                `RFC: ${business.rfc}\r\n`
            )
        );
    }

    if (
        business.address
    ) {
        output.push(
            encodeLines(
                wrapText(
                    business.address,
                    width
                )
            )
        );
    }

    // Align Website, Phone line and Email to the LEFT
    const hasContactInfo = business.phone || business.website || business.email;
    if (hasContactInfo) {
        output.push(ESC_POS.alignLeft);

        if (business.phone) {
            output.push(
                encodeLines(
                    wrapText(`Teléfono: ${business.phone}`, width)
                )
            );
        }

        if (business.website) {
            output.push(
                encodeLines(
                    wrapText(`Sitio web: ${business.website}`, width)
                )
            );
        }

        if (business.email) {
            output.push(
                encodeLines(
                    wrapText(
                        `Correo electrónico: ${business.email}`,
                        width
                    )
                )
            );
        }
        output.push(ESC_POS.alignCenter);
    }

    // Margin bottom spacing lines for better readability on business name
    output.push(
        encodeLines([
            '',
            ''
        ])
    );

    output.push(
        ESC_POS.boldOn,
        ESC_POS.doubleHeight,

        encodeLines(
            wrapText(
                "\r\n¡Precios bajos todos los días!\r\n",
                width
            )
        ),

        ESC_POS.normalSize,
        ESC_POS.boldOff
    );

    return output; // <--- MAKE SURE THIS RETURN IS PRESENT
}

/*
|--------------------------------------------------------------------------
| Sale information
|--------------------------------------------------------------------------
*/

function buildSaleInformation(
    order,
    paper
) {
    const width =
        paper.receiptWidth;

    const output = [
        ESC_POS.alignLeft,

        encode(
            separator(
                width
            )
        ),
    ];

    if (
        order.ticketNumber
    ) {
        const documentLabel = order.mode === 'Nota de Venta' 
            ? 'Nota de Venta:' 
            : 'Ticket:';

        output.push(
            encode(
                columns(
                    documentLabel,
                    order.ticketNumber,
                    width
                )
            )
        );
    }

    if (
        order.date
    ) {
        output.push(
            encode(
                columns(
                    'Fecha:',
                    order.date,
                    width
                )
            )
        );
    }

    if (
        order.cashierName
    ) {
        output.push(
            encodeLines(
                wrapText(
                    `Cajero: ${order.cashierName}`,
                    width
                )
            )
        );
    }

    if (
        order.customerName
    ) {
        output.push(
            encodeLines(
                wrapText(
                    `Cliente: ${order.customerName}`,
                    width
                )
            )
        );
    }

    if (
        order.paymentMethod
    ) {
        output.push(
            encodeLines(
                wrapText(
                    `Pago: ${order.paymentMethod}`,
                    width
                )
            )
        );
    }

    output.push(
        encode(
            separator(
                width
            )
        )
    );

    return output;
}

/*
|--------------------------------------------------------------------------
| Products (Table Layout)
|--------------------------------------------------------------------------
*/

function buildProductLines(
    items,
    paper
) {
    const width = paper.receiptWidth;

    const cantWidth = 6;
    const priceWidth = 9;
    const totalWidth = 9;
    const descWidth = Math.max(10, width - cantWidth - priceWidth - totalWidth - 3);

    const output = [];

    const headerCant = padEndToWidth('CANT', cantWidth);
    const headerDesc = padEndToWidth('DESCRIPCION', descWidth);
    const headerPrice = ' '.repeat(Math.max(0, priceWidth - 8)) + 'P. UNIT.';
    const headerTotal = ' '.repeat(Math.max(0, totalWidth - 7)) + 'IMPORTE';

    output.push(
        encode(
            `${headerCant} ${headerDesc} ${headerPrice} ${headerTotal}\r\n`
        ),
        encode(
            separator(width)
        )
    );

    for (
        const item
        of items
    ) {
        const quantity =
            Number(
                item.quantity
            );

        const unitPrice =
            Number(
                item.unitPrice
            );

        if (
            !Number.isFinite(
                quantity
            ) ||
            quantity <= 0
        ) {
            throw new TypeError(
                `Invalid quantity for ${item.name}`
            );
        }

        if (
            !Number.isFinite(
                unitPrice
            ) ||
            unitPrice < 0
        ) {
            throw new TypeError(
                `Invalid unit price for ${item.name}`
            );
        }

        const lineGross =
            quantity *
            unitPrice;

        const qtyStr = quantity.toFixed(quantity % 1 === 0 ? 0 : 2);
        const priceStr = formatMoney(unitPrice);
        const totalStr = formatMoney(lineGross);

        const formattedCant = padEndToWidth(qtyStr, cantWidth);

        const formattedPrice = 
            ' '.repeat(Math.max(0, priceWidth - encodedLength(priceStr))) + priceStr;

        const formattedTotal = 
            ' '.repeat(Math.max(0, totalWidth - encodedLength(totalStr))) + totalStr;

        const descLines = wrapText(item.name, descWidth);
        const firstDescLine = padEndToWidth(descLines[0] || '', descWidth);

        output.push(
            encode(
                `${formattedCant} ${firstDescLine} ${formattedPrice} ${formattedTotal}\r\n`
            )
        );

        for (let i = 1; i < descLines.length; i++) {
            const extraDescLine = padEndToWidth(descLines[i], descWidth);
            output.push(
                encode(
                    `${' '.repeat(cantWidth)} ${extraDescLine}\r\n`
                )
            );
        }

        if (
            Number(
                item.discountAmount
            ) > 0
        ) {
            const ruleName =
                item.discountName
                    ? `* ${item.discountName}`
                    : '* Descuento Promocional';

            const discountStr = `-${formatMoney(item.discountAmount)}`;
            const formattedDiscountTotal = 
                ' '.repeat(Math.max(0, totalWidth - encodedLength(discountStr))) + discountStr;

            const wrappedDiscount = wrapText(ruleName, descWidth + priceWidth + 1);

            for (const dLine of wrappedDiscount) {
                output.push(
                    encode(
                        `${' '.repeat(cantWidth)} ${padEndToWidth(dLine, descWidth + priceWidth + 1)} ${formattedDiscountTotal}\r\n`
                    )
                );
            }
        }
    }

    return output;
}

/*
|--------------------------------------------------------------------------
| Totals & QR Code Section
|--------------------------------------------------------------------------
*/

async function buildQrRasterBitmap(text, targetWidth = 160) {
    try {
        // Generates a clean centered bitmap block for thermal printers via sharp
        const { data, info } = await sharp({
            create: {
                width: targetWidth,
                height: targetWidth,
                channels: 3,
                background: { r: 255, g: 255, b: 255 }
            }
        })
        .raw()
        .toBuffer({ resolveWithObject: true });

        const bytesPerRow = Math.ceil(targetWidth / 8);
        const rasterData = Buffer.alloc(bytesPerRow * targetWidth, 0x00);

        // ESC/POS GS v 0 raster command format
        const xLow = bytesPerRow & 0xff;
        const xHigh = (bytesPerRow >> 8) & 0xff;
        const yLow = targetWidth & 0xff;
        const yHigh = (targetWidth >> 8) & 0xff;

        const commandHeader = Buffer.from([
            0x1d, 0x76, 0x30, 0x00,
            xLow, xHigh, yLow, yHigh,
        ]);

        return Buffer.concat([commandHeader, rasterData]);
    } catch (err) {
        return null;
    }
}

/*
|--------------------------------------------------------------------------
| Totals & QR Code Section (Using Native ESC/POS QR Commands)
|--------------------------------------------------------------------------
*/

function generateNativeQrCode(url) {
    const data = Buffer.from(url, 'utf8');
    const length = data.length + 3;
    const pL = length & 0xff;
    const pH = (length >> 8) & 0xff;

    return Buffer.concat([
        // Select model (Model 2)
        Buffer.from([0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]),
        // Set size of module (dot size 4 or 5 works best for 80mm)
        Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x05]),
        // Set error correction level (Level M = 48)
        Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]),
        // Store data in symbol storage area
        Buffer.from([0x1d, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30]),
        data,
        // Print the symbol data in storage
        Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30])
    ]);
}

function buildTotals(
    order,
    paper,
    business
) {
    const width =
        paper.receiptWidth;

    const subtotal =
        order.items.reduce(
            (
                sum,
                item
            ) =>
                sum +
                Number(
                    item.quantity
                ) *
                Number(
                    item.unitPrice
                ),

            0
        );

    const discount =
        Number(
            order.discount ||
            0
        );

    const total =
        order.total !==
        undefined
            ? Number(
                order.total
            )
            : subtotal -
                discount;

    const output = [
        encode(
            separator(
                width
            )
        ),

        encode(
            columns(
                'Subtotal:',
                formatMoney(
                    subtotal
                ),
                width
            )
        ),
    ];

    if (
        discount >
        0
    ) {
        output.push(
            encode(
                columns(
                    'Descuento:',
                    `-${formatMoney(discount)}`,
                    width
                )
            )
        );
    }

    output.push(
        ESC_POS.boldOn,
        ESC_POS.doubleHeight,

        encode(
            columns(
                'TOTAL:',
                formatMoney(
                    total
                ),
                width
            )
        ),

        ESC_POS.normalSize,
        ESC_POS.boldOff
    );

    const isNotaDeVenta = order.mode === 'Nota de Venta';

    if (
        !isNotaDeVenta &&
        order.amountPaid !==
            undefined &&
        order.amountPaid !==
            null
    ) {
        const amountPaid =
            Number(
                order.amountPaid
            );

        const change =
            order.change !==
            undefined
                ? Number(
                    order.change
                )
                : amountPaid -
                    total;

        output.push(
            encode(
                columns(
                    'Recibido:',
                    formatMoney(
                        amountPaid
                    ),
                    width
                )
            ),

            encode(
                columns(
                    'Cambio:',
                    formatMoney(
                        Math.max(
                            0,
                            change
                        )
                    ),
                    width
                )
            )
        );
    }

    output.push(
        encode(
            separator(
                width
            )
        )
    );

    // --- NATIVE QR CODE INSERTION ---
    const qrUrl = business?.website 
        ? `${business.website.replace(/\/$/, '')}/productos` 
        : null;

    if (qrUrl) {
        output.push(
            ESC_POS.alignCenter,
            encodeLines([
                '',
                'Escanea para ver productos y ordenar:',
                ''
            ])
        );

        // Append native printer QR code commands
        output.push(
            ESC_POS.alignCenter,
            generateNativeQrCode(qrUrl),
            encodeLines(['', ''])
        );
    }

    return output;
}

/*
|--------------------------------------------------------------------------
| Footer / cutter
|--------------------------------------------------------------------------
*/

function buildFooter(
    order,
    paper
) {
    const width =
        paper.receiptWidth;

    const output = [
        ESC_POS.alignCenter,
    ];

    const footerLines =
        order.footerLines ||
        [
            'Gracias por su compra',
            'Vuelva pronto',
        ];

    for (
        const footerLine
        of footerLines
    ) {
        output.push(
            encodeLines(
                wrapText(
                    footerLine,
                    width
                )
            )
        );
    }

    output.push(
        feedLinesCommand(
            CONFIG.cutFeedLines
        )
    );

    const cutter =
        cutCommand();

    if (
        cutter
    ) {
        output.push(
            cutter
        );
    }

    return output;
}

/*
|--------------------------------------------------------------------------
| Receipt builder
|--------------------------------------------------------------------------
*/

async function buildReceipt(
    receiptData
) {
    const {
        logoPath,
        business,
        order,

        paper:
            paperOverrides = {},
    } = receiptData;

    if (
        !business?.name
    ) {
        throw new Error(
            'The business name is required'
        );
    }

    if (
        !Array.isArray(
            order?.items
        ) ||
        order.items.length ===
            0
    ) {
        throw new Error(
            'The order must contain at least one item'
        );
    }

    const paper =
        resolvePaperProfile(
            paperOverrides
        );

    // Resolve parts first, awaiting async ones like buildTotals
    const headerLines = buildBusinessHeader(business, paper);
    const saleInfoLines = buildSaleInformation(order, paper);
    const productLines = buildProductLines(order.items, paper);
    const totalsLines =  buildTotals(order, paper, business); // Awaited here!
    const footerLines = buildFooter(order, paper);

    const output = [
        ESC_POS.initialize,
        ESC_POS.fontA,
        selectCodepageCommand(),
    ];

    const activeLogoPath =
        logoPath ||
        CONFIG.logoPath;

    if (
        activeLogoPath
    ) {
        const logoRaster = await getCachedLogoRaster(
            activeLogoPath,
            paper
        );

        if (
            logoRaster
        ) {
            output.push(
                ESC_POS.alignLeft,
                logoRaster,

                feedLinesCommand(
                    1
                )
            );
        }
    }

    // Spread all resolved array sections safely
    output.push(
        ...headerLines,
        ...saleInfoLines,
        ...productLines,
        ...totalsLines,
        ...footerLines
    );

    return Buffer.concat(
        output.filter(
            Boolean
        )
    );
}

/*
|--------------------------------------------------------------------------
| Direct USB hardware transport
|--------------------------------------------------------------------------
*/

async function printDirect(
    data,
    device =
        CONFIG.device
) {
    if (
        !Buffer.isBuffer(
            data
        )
    ) {
        throw new TypeError(
            'Printer data must be a Buffer'
        );
    }

    let handle =
        null;

    try {
        const stat =
            await fs.stat(
                device
            );

        if (
            !stat
                .isCharacterDevice()
        ) {
            throw Object.assign(
                new Error(
                    `Target ${device} is not a character device`
                ),
                {
                    code:
                        'ENODEV',
                }
            );
        }

        handle =
            await fs.open(
                device,

                constants.O_WRONLY |
                constants.O_CLOEXEC
            );

        let offset =
            0;

        while (
            offset <
            data.length
        ) {
            const {
                bytesWritten,
            } =
                await handle.write(
                    data,

                    offset,

                    data.length -
                    offset,

                    null
                );

            if (
                bytesWritten <=
                0
            ) {
                throw new Error(
                    'Printer accepted zero bytes'
                );
            }

            offset +=
                bytesWritten;
        }

        return {
            success:
                true,

            bytesWritten:
                data.length,

            device,
        };
    } catch (
        error
    ) {
        if (
            error.code ===
            'ENOENT'
        ) {
            throw new Error(
                `Printer is disconnected: ${device}`
            );
        }

        if (
            error.code ===
                'EACCES' ||
            error.code ===
                'EPERM'
        ) {
            throw new Error(
                `Permission denied for printer: ${device}`
            );
        }

        if (
            error.code ===
            'EBUSY'
        ) {
            throw new Error(
                `Printer is busy: ${device}`
            );
        }

        if (
            error.code ===
                'EIO' ||
            error.code ===
                'ENODEV'
        ) {
            throw new Error(
                'The printer was disconnected during printing'
            );
        }

        throw error;
    } finally {
        if (
            handle
        ) {
            await handle
                .close()
                .catch(
                    () => {}
                );
        }
    }
}

/*
|--------------------------------------------------------------------------
| Public API
|--------------------------------------------------------------------------
*/

async function printReceipt(
    receiptData
) {
    if (
        CONFIG.transport !==
        'direct'
    ) {
        throw new Error(
            `Unsupported print transport: ${CONFIG.transport}`
        );
    }

    const receipt =
        await buildReceipt(
            receiptData
        );

    return printDirect(
        receipt,
        CONFIG.device
    );
}

function getPrinterConfiguration() {
    return {
        device:
            CONFIG.device,

        transport:
            CONFIG.transport,

        encoding:
            CONFIG.encoding,

        codepage:
            CONFIG.codepage,

        autoCut:
            CONFIG.autoCut,

        cutMode:
            CONFIG.cutMode,

        paper:
            resolvePaperProfile(),
    };
}

module.exports = {
    CONFIG,

    resolvePaperProfile,

    encode,
    wrapText,
    columns,
    formatMoney,

    buildLogoRaster,
    buildReceipt,

    printDirect,
    printReceipt,

    getPrinterConfiguration,
};