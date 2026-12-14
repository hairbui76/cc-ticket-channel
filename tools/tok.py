#!/usr/bin/env python3
"""Attribute a Claude worker session's input tokens: base prompt vs tool results (by kind), carried over the remaining API calls."""
import argparse, json, glob, os, re, collections, time
from datetime import date, datetime, timezone
def kind_of(name, inp):
    if name == 'Bash':
        c = (inp.get('command') or '')
        if re.search(r'\b(bun (run )?(test|check)|test:full|check:changed|pytest|tsc|typecheck|playwright)', c): return 'bash:test/typecheck'
        if re.search(r'^\s*(git )|&& git |; git ', c): return 'bash:git'
        if re.search(r'\b(rg|grep|cat|sed -n|head|tail|ls|find|wc)\b', c): return 'bash:explore'
        return 'bash:other'
    if name in ('Read',): return 'Read'
    if name in ('Grep','Glob'): return 'Grep/Glob'
    if name in ('Edit','Write','MultiEdit','NotebookEdit'): return 'Edit/Write'
    if name in ('Agent','Task'): return 'Subagent'
    if name.startswith('mcp__'): return 'mcp'
    return 'other:'+name
def size(c):
    if isinstance(c, str): return len(c)
    n = 0
    for b in c or []:
        if isinstance(b, dict):
            n += len(b.get('text') or '') + (1500*4 if b.get('type') == 'image' else 0)
    return n
def analyse(path, since=None, until=None):
    calls = []            # per API call: usage
    seen = set(); tools = {}; events = []   # events: (call_index, kind, chars)
    reads = collections.Counter(); first_edit_call = None
    out_chars = 0
    needs_date = since is not None or until is not None
    for line in open(path, errors='replace'):
        try: d = json.loads(line)
        except Exception: continue
        if d.get('isSidechain'): continue
        if needs_date:
            timestamp = d.get('timestamp')
            if isinstance(timestamp, str):
                try:
                    started = datetime.fromisoformat(timestamp.replace('Z', '+00:00'))
                except ValueError:
                    pass
                else:
                    if started.tzinfo is not None:
                        started = started.astimezone(timezone.utc)
                    started = started.date()
                    if (since and started < since) or (until and started > until):
                        return None
                    needs_date = False
        m = d.get('message') or {}
        if d.get('type') == 'assistant':
            mid = m.get('id'); u = m.get('usage') or {}
            if mid and mid not in seen:
                seen.add(mid)
                calls.append((u.get('input_tokens',0), u.get('cache_read_input_tokens',0), u.get('cache_creation_input_tokens',0), u.get('output_tokens',0)))
            for b in m.get('content') or []:
                if isinstance(b, dict) and b.get('type') == 'tool_use':
                    k = kind_of(b.get('name',''), b.get('input') or {})
                    tools[b.get('id')] = k
                    if k == 'Read': reads[(b.get('input') or {}).get('file_path')] += 1
                    if k == 'Edit/Write' and first_edit_call is None: first_edit_call = len(calls)
                    events.append((len(calls), 'tool_input:'+('Edit/Write' if k=='Edit/Write' else 'other'), len(json.dumps(b.get('input') or {}))))
        elif d.get('type') == 'user':
            c = m.get('content')
            if isinstance(c, list):
                for b in c:
                    if isinstance(b, dict) and b.get('type') == 'tool_result':
                        events.append((len(calls), tools.get(b.get('tool_use_id'), 'other'), size(b.get('content'))))
                    elif isinstance(b, dict) and b.get('type') == 'text':
                        events.append((len(calls), 'user/ticket text', len(b.get('text') or '')))
            elif isinstance(c, str):
                events.append((len(calls), 'user/ticket text', len(c)))
    if needs_date or len(calls) < 3: return None
    N = len(calls)
    ctx = [a+b+c for a,b,c,_ in calls]
    tot_in = sum(ctx); base = ctx[0]
    carried = collections.Counter(); raw = collections.Counter()
    for i, k, ch in events:
        t = ch/3.6
        raw[k] += t
        carried[k] += t * max(0, N - i)     # re-read on every later call
    carried['base prompt (system+tools+CLAUDE.md)'] = base * N
    return dict(path=os.path.basename(path), N=N, tot_in=tot_in, base=base, peak=max(ctx), cw=sum(c for _,_,c,_ in calls), out=sum(o for *_,o in calls),
                carried=carried, raw=raw, dup_reads=sum(v-1 for v in reads.values() if v>1), reads=sum(reads.values()),
                pre_edit_in=sum(ctx[:first_edit_call]) if first_edit_call else tot_in, has_edit=first_edit_call is not None)


def summarize(rows):
    calls = sum(row['N'] for row in rows)
    total = sum(row['tot_in'] for row in rows)
    carried = collections.Counter()
    for row in rows:
        carried.update(row['carried'])
    large = [row for row in rows if row['peak'] > 150_000]
    return {
        'sessions': len(rows),
        'api_calls': calls,
        'input_tokens': total,
        'avg_context': total / calls if calls else 0,
        'peak_context': max((row['peak'] for row in rows), default=0),
        'input_share_by_kind': {kind: tokens / total if total else 0 for kind, tokens in carried.items()},
        'sessions_over_150k': len(large),
        'sessions_over_150k_input_share': sum(row['tot_in'] for row in large) / total if total else 0,
        'input_tokens_before_first_edit': sum(row['pre_edit_in'] for row in rows),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('projects_dir', help='directory containing session .jsonl files')
    parser.add_argument('days', nargs='?', type=float, help='maximum file age in days (default: 10 without date bounds)')
    parser.add_argument('--since', type=date.fromisoformat, help='include sessions starting on or after YYYY-MM-DD (UTC)')
    parser.add_argument('--until', type=date.fromisoformat, help='include sessions starting on or before YYYY-MM-DD (UTC)')
    parser.add_argument('--json', action='store_true', help='emit an aggregate JSON summary instead of per-session rows')
    args = parser.parse_args()
    if args.since and args.until and args.since > args.until:
        parser.error('--since must be on or before --until')

    days = args.days
    if days is None and args.since is None and args.until is None:
        days = 10
    rows = []
    for path in glob.glob(os.path.join(args.projects_dir, '*.jsonl')):
        if days is not None and time.time() - os.path.getmtime(path) > days * 86400:
            continue
        row = analyse(path, args.since, args.until)
        if row:
            rows.append(row)
    print(json.dumps(summarize(rows) if args.json else rows))


if __name__ == '__main__':
    main()
