import json
import struct

ASAR = r'D:\dsh正式版\resources\app.asar'
TARGET = '/dsh/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js'
OUT = r'D:\dsh-plugins\dsh-pr-desk\test\_dsn-jsonschema.mjs'

f = open(ASAR, 'rb')
head = f.read(16)
hdr_len = struct.unpack('<I', head[12:16])[0]
f.seek(16)
idx = json.loads(f.read(hdr_len).decode('utf-8', 'replace'))


def find(node, path, target):
    for name, child in node.get('files', {}).items():
        p = path + '/' + name
        if p == target:
            return child
        if 'files' in child:
            r = find(child, p, target)
            if r:
                return r
    return None


node = find(idx, '', TARGET)
f.seek(int(node['offset']) + 16 + hdr_len)
src = f.read(int(node['size'])).decode('utf-8')

# asar 里这个文件的 offset 前有几字节错位（开头会混进上一个文件的尾巴，实测是 "map"）。
# 从第一个块注释起截断，保证从真实文件头开始。
first = src.find('/**')
if first > 0:
    src = src[first:]

STUB_ERR = "class HarnessError extends Error { constructor(m, c) { super(m); this.code = c; } }"
STUB_UTIL = """function assertNever(v, t) { throw new Error('unexpected ' + t + ': ' + v); }
function isJsonValue(v) { try { JSON.stringify(v); return true; } catch { return false; } }"""

src = src.replace("import { HarnessError } from '@deepseek-ai/dsh-llm';", STUB_ERR)
src = src.replace(
    "import { assertNever, isJsonValue } from '@deepseek-ai/dsh-util-values';", STUB_UTIL)

# 砍掉 sourceMappingURL 注释及其后残留的碎屑（原文末尾会多一个孤立的 "."）
cut = src.find('//# sourceMappingURL')
if cut >= 0:
    src = src[:cut]
src = src.rstrip().rstrip('.').rstrip()

open(OUT, 'w', encoding='utf-8').write(src)
print('written', len(src), '| tail:', repr(src[-40:]))
