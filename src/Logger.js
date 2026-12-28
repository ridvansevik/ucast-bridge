/**
 * Logger — Renkli konsol günlüğü + arayüzden görülebilen hafıza tamponu.
 *
 * Son MAX_ENTRIES kayıt hafızada tutulur; web arayüzündeki "Günlük" çekmecesi
 * bunları /api/logs üzerinden okur. Böylece siyah konsol penceresine bakmadan
 * hataların nedenini görebilirsin.
 */

const MAX_ENTRIES = 500;

/**
 * Günlükte hesap bilgisi görünmesin: IPTV adresleri kullanıcı adını ve şifreyi taşır (…/live/ad/şifre/12.ts, ?username=…&password=…)
 * ve günlük ekran görüntüsüyle paylaşılabiliyor.
 */
function redact(text) {
    return String(text)
        .replace(/([?&](?:username|user|password|pass|pwd|token|api_?key|key|auth)=)[^&\s"')]+/gi, '$1***')
        .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***@')
        .replace(/(https?:\/\/[^/\s]+\/(?:live|movie|series|timeshift)\/)[^/\s]+\/[^/\s]+\//gi, '$1***/***/')
        .replace(/(https?:\/\/[^/\s]+\/)[^/\s]+\/[^/\s]+(\/\d+(?:\.(?:ts|m3u8))?)(?=$|[\s"'),])/gi, '$1***/***$2');
}

class Logger {
    /** @type {{ id: number, time: string, level: string, module: string, message: string }[]} */
    static _buffer = [];
    static _nextId = 1;

    static _timestamp() {
        return new Date().toLocaleTimeString('tr-TR', { hour12: false });
    }

    static _remember(level, module, message) {
        Logger._buffer.push({
            id: Logger._nextId++,
            time: new Date().toISOString(),
            level,
            module,
            message: String(message).replace(/\x1b\[[0-9;]*m/g, '').trim()
        });
        if (Logger._buffer.length > MAX_ENTRIES) Logger._buffer.shift();
    }

    /**
     * Hafızadaki kayıtları döndürür.
     * @param {number} [sinceId=0] - Bu kimlikten SONRAKİ kayıtlar
     * @param {string} [minLevel] - 'warn' → sadece uyarı+hata, 'error' → sadece hata
     */
    static getEntries(sinceId = 0, minLevel = null) {
        const levels = minLevel === 'error' ? ['error']
            : minLevel === 'warn' ? ['warn', 'error']
            : null;
        return Logger._buffer.filter(e => e.id > sinceId && (!levels || levels.includes(e.level)));
    }

    static info(module, message) {
        message = redact(message);
        Logger._remember('info', module, message);
        console.log(`\x1b[90m[${Logger._timestamp()}]\x1b[0m \x1b[36m[INFO]\x1b[0m \x1b[32m[${module}]\x1b[0m ${message}`);
    }

    static warn(module, message) {
        message = redact(message);
        Logger._remember('warn', module, message);
        console.log(`\x1b[90m[${Logger._timestamp()}]\x1b[0m \x1b[33m[WARN]\x1b[0m \x1b[32m[${module}]\x1b[0m ${message}`);
    }

    static error(module, message, err = null) {
        message = redact(message);
        let full = message;
        if (err) {
            const detail = redact(err instanceof Error ? err.message : String(err));
            if (detail && !full.includes(detail)) full += ` — ${detail}`;
        }
        Logger._remember('error', module, full);
        console.log(`\x1b[90m[${Logger._timestamp()}]\x1b[0m \x1b[31m[ERROR]\x1b[0m \x1b[32m[${module}]\x1b[0m ${message}`);
        if (err) {
            console.error(redact(err instanceof Error ? err.stack || err.message : String(err)));
        }
    }

    static success(module, message) {
        message = redact(message);
        Logger._remember('success', module, message);
        console.log(`\x1b[90m[${Logger._timestamp()}]\x1b[0m \x1b[32m[SUCCESS]\x1b[0m \x1b[32m[${module}]\x1b[0m ${message}`);
    }

    static debug(module, message) {
        if (process.env.DEBUG) {
            console.log(`\x1b[90m[${Logger._timestamp()}]\x1b[0m \x1b[35m[DEBUG]\x1b[0m \x1b[32m[${module}]\x1b[0m ${message}`);
        }
    }
}

Logger.redact = redact;
module.exports = Logger;
