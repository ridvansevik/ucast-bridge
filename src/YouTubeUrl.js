/**
 * YouTube adresleri: watch?v=, youtu.be/, /shorts/, /live/, /embed/ (m., music., nocookie dahil).
 */

/** YouTube adresinden 11 karakterlik video kimliği (değilse null) */
function youtubeId(url) {
    let u;
    try { u = new URL(String(url || '')); } catch (e) { return null; }
    const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        id = u.searchParams.get('v');
        const m = /^\/(?:shorts|live|embed|v)\/([^/?#]+)/.exec(u.pathname);
        if (!id && m) id = m[1];
    }
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

module.exports = { youtubeId };
