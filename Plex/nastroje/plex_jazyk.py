#!/usr/bin/env python3
"""
Jazykova kontrola popisu z Plexu (doplnek k plex_preklad.py).

Najde vsechny polozky, jejichz popis neni cesky (anglicky, slovensky,
francouzsky, madarsky ...), a volitelne i polozky s uplne chybejicim
popisem. Vysledek ulozi jako queue.json, se kterym umi pracovat
plex_preklad.py (prikazy next / stat / build).

Potrebuje knihovnu lingua:  pip install lingua-language-detector

Pouziti:
  python plex_jazyk.py --export plex_export.json --work prace [--hotovo plex_import_hotovo.txt] [--fill]

  --fill   do fronty prida i polozky bez popisu (task = 'fill');
           domaci videa (svatba, VIDEO_TS, WhatsApp ...) se preskakuji.

Kazda polozka ve fronte ma navic pole 'task' ('tr' = prelozit, 'fill' = doplnit)
a 'lang' (zjisteny jazyk).
"""
import argparse, json, os, re, collections

HOME_VIDEO = re.compile(r'^(9AfilmCenzura|chorvatsko|Dovolena|Star[aá] 8mm|SUPRA|svatba|VIDEO_TS|VTS_|WhatsApp)', re.I)
PLACEHOLDER = re.compile(r'^(tba|tbd|\.+|-+|epizoda \d+\.?|\d+\. díl|díl \d+)$', re.I)
SK_LETTERS = set('äôľĺŕ')
CZ_LETTERS = set('ěřů')
SK_WORDS = re.compile(r'\b(sa|aj|ktor\w*|keď|však|ešte|niečo|nie|môže|pretože|veľmi|bol|bola|bolo|boli|tiež|sú|ich|ako|svoj|svojho|dievča|alebo|len|lebo|teraz)\b', re.I)
CZ_WORDS = re.compile(r'\b(se|jsou|kter\w*|když|ještě|něco|není|může|protože|velmi|byl|byla|bylo|byli|také|jako|svůj|svého|dívka|nebo|jen|teď|jejich)\b', re.I)


def load(path):
    with open(path, encoding='utf-8-sig') as f:
        return json.load(f)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--export', required=True)
    p.add_argument('--work', required=True)
    p.add_argument('--hotovo')
    p.add_argument('--fill', action='store_true')
    a = p.parse_args()

    from lingua import Language, LanguageDetectorBuilder
    langs = [Language.CZECH, Language.SLOVAK, Language.ENGLISH, Language.GERMAN, Language.FRENCH,
             Language.SPANISH, Language.POLISH, Language.ITALIAN, Language.HUNGARIAN, Language.DUTCH,
             Language.SWEDISH, Language.BOKMAL, Language.DANISH, Language.PORTUGUESE, Language.RUSSIAN]
    det = LanguageDetectorBuilder.from_languages(*langs).build()
    cz_sk = LanguageDetectorBuilder.from_languages(Language.CZECH, Language.SLOVAK).build()

    done = set()
    if a.hotovo and os.path.exists(a.hotovo):
        done = {l.strip() for l in open(a.hotovo, encoding='utf-8') if l.strip()}

    queue, stats = [], collections.Counter()
    for x in load(a.export):
        if x['ratingKey'] in done:
            continue
        s = (x.get('summary') or '').strip()
        if not s or PLACEHOLDER.match(s):
            lang = 'EMPTY'
        else:
            r = det.detect_language_of(s)
            lang = r.name if r else 'NONE'
            low = s.lower()
            cz = len(CZ_WORDS.findall(s)) + sum(low.count(c) for c in CZ_LETTERS)
            sk = len(SK_WORDS.findall(s)) + sum(low.count(c) for c in SK_LETTERS)
            if lang not in ('SLOVAK', 'CZECH') and cz >= 1 and sk == 0 and set(low) & CZ_LETTERS:
                lang = 'CZECH'      # kratky cesky text, ktery lingua netrefila
            elif lang in ('SLOVAK', 'CZECH') or cz + sk >= 3:
                if sk > cz:
                    lang = 'SLOVAK'
                elif cz > sk:
                    lang = 'CZECH'
                else:
                    conf = next((c.value for c in cz_sk.compute_language_confidence_values(s) if c.language == Language.SLOVAK), 0.0)
                    lang = 'SLOVAK' if conf > 0.85 else 'CZECH'
        stats[(x['type'], lang)] += 1
        if lang == 'EMPTY':
            if not a.fill or HOME_VIDEO.match(x.get('title') or ''):
                continue
            task = 'fill'
        elif lang in ('CZECH', 'NONE'):
            continue
        else:
            task = 'tr'
        y = dict(x); y['task'] = task; y['lang'] = lang
        queue.append(y)

    queue.sort(key=lambda x: (x['task'] != 'tr', x['type'], x.get('show') or x['title'],
                              int(x.get('season') or 0), int(x.get('episode') or 0)))
    os.makedirs(a.work, exist_ok=True)
    with open(os.path.join(a.work, 'queue.json'), 'w', encoding='utf-8') as f:
        json.dump(queue, f, ensure_ascii=False)
    for k in sorted(stats):
        print(k, stats[k])
    c = collections.Counter((x['task'], x['type']) for x in queue)
    print('Fronta:', dict(c))


if __name__ == '__main__':
    main()
