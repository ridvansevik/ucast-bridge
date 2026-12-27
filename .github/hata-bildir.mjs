// Kırılan her testi GitHub'da ayrı bir hata notu olarak gösterir (günlüğü açmadan adı ve nedeni okunur).
const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export default async function* report(source) {
    for await (const { type, data } of source) {
        if (type !== 'test:fail' || (data.details?.error?.failureType === 'subtestsFailed')) continue;
        const err = data.details?.error?.cause ?? data.details?.error;
        const file = String(data.file || '').replace(/\\/g, '/').replace(/^.*\/test\//, 'test/');
        yield `\n::error file=${file},line=${data.line || 1}::${esc(`${data.name}\n${err?.message ?? err}`.slice(0, 1500))}\n`;
    }
}
