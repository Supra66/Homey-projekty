#!/usr/bin/env python3
"""
plex_preklad.py - pomocny nastroj pro preklad popisu z Plexu do cestiny.

Pracuje nad souborem plex_export.json (vytvori ho plex-export.ps1) a vyrabi
soubory preklad_NNN.json, ktere do Plexu zapise plex-import.ps1.

Pouziti (vse v jedne pracovni slozce WORK):

  1) Roztridit popisy podle jazyka a pripravit frontu k prekladu:
       python3 plex_preklad.py --work WORK classify --export plex_export.json \
               [--hotovo plex_import_hotovo.txt]
     - do fronty jdou popisy, ktere vypadaji anglicky ('en')
     - polozky uvedene v plex_import_hotovo.txt se preskoci (uz jsou prelozene)
     - nejiste popisy ('other') vypise prikaz 'others'; ty, ktere chces prelozit,
       pridej po jednom ratingKey na radek do WORK/include.txt a spust classify znovu

  2) Vypsat dalsich N polozek k prekladu (ratingKey <TAB> kontext <TAB> anglicky text):
       python3 plex_preklad.py --work WORK next 80

  3) Preklady psat do WORK/tr/bNNN.tsv, jeden radek = jedna polozka:
       KEY|cesky text
     - zalomeni radku v popisu se zapise jako \\n
     - KEY|#SKIP  = polozku zamerne neprekladat (zustane anglicky)
     - cislo NNN v nazvu souboru = cislo vystupniho preklad_NNN.json
       (navazuj na posledni existujici preklad_*.json v C:\\Projekty\\Plex)

  4) Prubeh:
       python3 plex_preklad.py --work WORK stat

  5) Sestavit preklad_NNN.json (s kontrolami: neznamy klic, prazdny text,
     duplicity, podezrele znaky mimo latinku):
       python3 plex_preklad.py --work WORK build --out VYSTUPNI_SLOZKA

  Nejiste polozky ('other' = ani zjevne cesky, ani zjevne anglicky):
       python3 plex_preklad.py --work WORK others
"""
import argparse
import collections
import glob
import json
import os
import re
import sys

EN = set(("the a an and of to in is his her their with for on as by at from that this who when "
          "after but are was be has have it its they he she him them into while must about will one "
          "new life").split())
CZ = set(("a je se na že ve v s k ale jako jeho její který která které aby když po do od pro při "
          "za tak už jsou byl být jen").split())
CZ_DIACRITICS = re.compile(r'[ěščřžýáíéůúťďňäôľĺŕ]', re.I)
TYPE_ORDER = {'movie': 0, 'show': 1, 'season': 2, 'episode': 3}
OK_CHARS = set('–—„“‚‘’…″′•·×€°')


def detect_lang(text):
    words = re.findall(r"[^\W\d_]+", text.lower())
    if not words:
        return 'empty'
    en = sum(w in EN for w in words) / len(words)
    cz = sum(w in CZ for w in words) / len(words)
    dia = len(CZ_DIACRITICS.findall(text)) / max(1, len(text))
    if dia > 0.01 or cz > en or (cz > 0 and cz == en):
        return 'cz'
    if en >= 0.08:
        return 'en'
    return 'other'


def num(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0


def sort_key(x):
    name = x.get('show') if x['type'] in ('season', 'episode') else x.get('title')
    return (TYPE_ORDER.get(x['type'], 9), (name or '').lower(), num(x.get('season')), num(x.get('episode')))


def read_keys(path):
    if not path or not os.path.exists(path):
        return set()
    with open(path, encoding='utf-8-sig') as f:
        return {line.strip() for line in f if line.strip()}


def load_queue(work):
    path = os.path.join(work, 'queue.json')
    if not os.path.exists(path):
        sys.exit('Chybi queue.json - nejdriv spust prikaz classify.')
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def load_done(work):
    done = {}
    for path in sorted(glob.glob(os.path.join(work, 'tr', 'b*.tsv'))):
        with open(path, encoding='utf-8') as f:
            for line in f:
                line = line.rstrip('\n')
                if not line.strip():
                    continue
                key, text = re.split(r'[\t|]', line, maxsplit=1)
                done[key.strip()] = text.strip().replace('\\n', '\n')
    return done


def context(x):
    if x['type'] == 'movie':
        return x['title'] + (' ({})'.format(x['year']) if x.get('year') else '')
    if x['type'] == 'season':
        return '{} – {}'.format(x.get('show'), x['title'])
    if x['type'] == 'episode':
        return '{} S{}E{} {}'.format(x.get('show'), x.get('season'), x.get('episode'), x['title'])
    return x['title']


def one_line(text):
    return text.replace('\r', '').replace('\n', '\\n')


def cmd_classify(a):
    with open(a.export, encoding='utf-8-sig') as f:
        data = json.load(f)
    hotovo = read_keys(a.hotovo)
    include = read_keys(os.path.join(a.work, 'include.txt'))
    stats = collections.Counter()
    queue, others = [], []
    for x in data:
        key = str(x['ratingKey'])
        text = (x.get('summary') or '').strip()
        lang = detect_lang(text) if text else 'empty'
        stats[(x['type'], lang)] += 1
        if key in hotovo:
            continue
        item = {'ratingKey': key, 'section': x['section'], 'type': x['type'], 'title': x.get('title') or '',
                'show': x.get('show') or '', 'season': x.get('season'), 'episode': x.get('episode'),
                'year': x.get('year'), 'summary': text, 'lang': lang}
        if lang == 'en' or key in include:
            queue.append(item)
        elif lang == 'other':
            others.append(item)
    queue.sort(key=sort_key)
    others.sort(key=sort_key)
    os.makedirs(os.path.join(a.work, 'tr'), exist_ok=True)
    with open(os.path.join(a.work, 'queue.json'), 'w', encoding='utf-8') as f:
        json.dump(queue, f, ensure_ascii=False)
    with open(os.path.join(a.work, 'others.json'), 'w', encoding='utf-8') as f:
        json.dump(others, f, ensure_ascii=False)
    for (t, lang), n in sorted(stats.items()):
        print(t, lang, n)
    print('preskoceno (uz v plex_import_hotovo.txt):', len(hotovo))
    print('k prekladu:', len(queue), ' nejistych (others):', len(others))


def cmd_next(a):
    done = load_done(a.work)
    shown = 0
    for x in load_queue(a.work):
        if x['ratingKey'] in done:
            continue
        print('{}\t[{}] {}\t{}'.format(x['ratingKey'], x['type'], context(x), one_line(x['summary'])))
        shown += 1
        if shown >= a.count:
            break


def cmd_stat(a):
    queue = load_queue(a.work)
    done = load_done(a.work)
    total = collections.Counter(x['type'] for x in queue)
    ready = collections.Counter(x['type'] for x in queue if x['ratingKey'] in done)
    for t in sorted(total, key=lambda t: TYPE_ORDER.get(t, 9)):
        print(t, ready[t], '/', total[t])
    print('celkem', sum(ready.values()), '/', len(queue))


def cmd_others(a):
    with open(os.path.join(a.work, 'others.json'), encoding='utf-8') as f:
        for x in json.load(f):
            print('{}\t[{}] {}\t{}'.format(x['ratingKey'], x['type'], context(x), one_line(x['summary'])[:300]))


def cmd_build(a):
    queue = {x['ratingKey']: x for x in load_queue(a.work)}
    os.makedirs(a.out, exist_ok=True)
    problems = 0
    for path in sorted(glob.glob(os.path.join(a.work, 'tr', 'b*.tsv'))):
        number = re.search(r'b(\d+)\.tsv$', path).group(1)
        out, seen = [], set()
        with open(path, encoding='utf-8') as f:
            for line in f:
                line = line.rstrip('\n')
                if not line.strip():
                    continue
                key, text = re.split(r'[\t|]', line, maxsplit=1)
                key, text = key.strip(), text.strip().replace('\\n', '\n')
                if key not in queue:
                    print('CHYBA', os.path.basename(path), key, 'neni ve fronte'); problems += 1; continue
                if key in seen:
                    print('CHYBA', os.path.basename(path), key, 'je v souboru dvakrat'); problems += 1; continue
                seen.add(key)
                if text == '#SKIP':
                    continue
                if not text:
                    print('CHYBA', os.path.basename(path), key, 'prazdny preklad'); problems += 1; continue
                src = queue[key]['summary']
                odd = {c for c in text if ord(c) > 0x24F and c not in OK_CHARS and c not in src}
                if odd:
                    print('POZOR', os.path.basename(path), key, 'podezrele znaky:', ''.join(sorted(odd)))
                x = queue[key]
                out.append({'ratingKey': key, 'section': x['section'], 'type': x['type'],
                            'title': x['title'], 'summary': text})
        target = os.path.join(a.out, 'preklad_{}.json'.format(number))
        with open(target, 'w', encoding='utf-8') as f:
            json.dump(out, f, ensure_ascii=False, indent=1)
        print(os.path.basename(target), len(out))
    if problems:
        sys.exit('Nalezeno chyb: {}'.format(problems))


def main():
    p = argparse.ArgumentParser(description='Preklad popisu z Plexu do cestiny')
    p.add_argument('--work', default='.', help='pracovni slozka (queue.json, tr/)')
    sub = p.add_subparsers(dest='cmd', required=True)
    c = sub.add_parser('classify'); c.add_argument('--export', required=True); c.add_argument('--hotovo')
    n = sub.add_parser('next'); n.add_argument('count', type=int, nargs='?', default=80)
    sub.add_parser('stat'); sub.add_parser('others')
    b = sub.add_parser('build'); b.add_argument('--out', required=True)
    a = p.parse_args()
    {'classify': cmd_classify, 'next': cmd_next, 'stat': cmd_stat,
     'others': cmd_others, 'build': cmd_build}[a.cmd](a)


if __name__ == '__main__':
    main()
