"""Gör appens lätta cyklistmodell av man.glb: bara det som syns, packade hörn och små texturer
som vanliga filer (appens säkerhetsregler tillåter inte inbäddade bilder i en .glb).

    python3 3d/modeller/lattvikt.py        (kräver numpy och Pillow)
"""
import io, json, struct
from pathlib import Path
import numpy as np
from PIL import Image

HERE = Path(__file__).parent
OUT = HERE.parent.parent / 'src/renderer/world3d/assets'
DROP = {'Mouth', 'Teeth', 'Tongue', 'Eyelashes', 'Skin details'}   # syns aldrig på en cyklist
NO_TEXTURE = {'Shoes', 'Briefs'}                                  # målas om i cyclist.js
SIZE = {'Skin': 1024, 'Hair': 512, 'Eyes': 128, 'Eyebrows': 128}
TYPES = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
COUNT = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}

raw = (HERE / 'man.glb').read_bytes()
jl = struct.unpack('<I', raw[12:16])[0]
g = json.loads(raw[20:20 + jl])
blob = raw[28 + jl:]

def view(i):
    v = g['bufferViews'][i]
    o = v.get('byteOffset', 0)
    return blob[o:o + v['byteLength']]

def read(i):
    a = g['accessors'][i]
    v = g['bufferViews'][a['bufferView']]
    t, n = np.dtype(TYPES[a['componentType']]), COUNT[a['type']]
    stride = v.get('byteStride', t.itemsize * n)
    start = v.get('byteOffset', 0) + a.get('byteOffset', 0)
    rows = np.ndarray((a['count'], n), t, blob, start, (stride, t.itemsize)).copy()
    if a.get('normalized'):
        rows = rows.astype(np.float32) / np.iinfo(t).max
    return rows

out, views, accessors = bytearray(), [], []
def add(arr, ctype, kind, target=None, norm=False, bounds=False):
    while len(out) % 4: out.append(0)
    b = arr.tobytes()
    v = {'buffer': 0, 'byteOffset': len(out), 'byteLength': len(b)}
    if target: v['target'] = target
    views.append(v); out.extend(b)
    a = {'bufferView': len(views) - 1, 'componentType': ctype, 'count': len(arr), 'type': kind}
    if norm: a['normalized'] = True
    if bounds: a['min'], a['max'] = arr.min(0).tolist(), arr.max(0).tolist()
    accessors.append(a)
    return len(accessors) - 1

materials, images, textures, prims = [], [], [], []
OUT.mkdir(parents=True, exist_ok=True)
for p in g['meshes'][0]['primitives']:
    m = g['materials'][p['material']]
    if m['name'] in DROP: continue
    at = {k: read(i) for k, i in p['attributes'].items()}
    ix = read(p['indices'])[:, 0].astype(np.int64)
    used, ix = np.unique(ix, return_inverse=True)
    at = {k: v[used] for k, v in at.items()}
    n4 = np.zeros((len(used), 4), np.int8); n4[:, :3] = np.round(at['NORMAL'] * 127)
    w = at['WEIGHTS_0'] / at['WEIGHTS_0'].sum(1, keepdims=True)
    w8 = np.round(w * 255).astype(np.int32); w8[np.arange(len(w8)), w8.argmax(1)] += 255 - w8.sum(1)
    na = add(n4, 5120, 'VEC3', 34962, True); views[-1]['byteStride'] = 4
    prim = {'attributes': {
        'POSITION': add(at['POSITION'].astype(np.float32), 5126, 'VEC3', 34962, bounds=True),
        'NORMAL': na,
        'JOINTS_0': add(at['JOINTS_0'].astype(np.uint8), 5121, 'VEC4', 34962),
        'WEIGHTS_0': add(w8.astype(np.uint8), 5121, 'VEC4', 34962, True)},
        'indices': add(ix.astype(np.uint16 if len(used) < 65536 else np.uint32), 5123 if len(used) < 65536 else 5125, 'SCALAR', 34963),
        'material': len(materials)}
    pbr = dict(m.get('pbrMetallicRoughness', {}))
    mat = {k: v for k, v in m.items() if k in ('name', 'alphaMode', 'alphaCutoff', 'doubleSided')}
    tex = pbr.get('baseColorTexture')
    mat['pbrMetallicRoughness'] = {'metallicFactor': 0, 'roughnessFactor': .65, **({'baseColorFactor': pbr['baseColorFactor']} if 'baseColorFactor' in pbr else {})}
    if tex and m['name'] not in NO_TEXTURE:
        prim['attributes']['TEXCOORD_0'] = add(at['TEXCOORD_0'].astype(np.float32), 5126, 'VEC2', 34962)
        img = Image.open(io.BytesIO(view(g['images'][g['textures'][tex['index']]['source']]['bufferView'])))
        s = SIZE.get(m['name'], 256); img.thumbnail((s, s), Image.LANCZOS)
        alpha = m.get('alphaMode', 'OPAQUE') != 'OPAQUE'
        name = 'rider-' + m['name'].lower() + ('.png' if alpha else '.jpg')
        if alpha: img.convert('RGBA').quantize(128).save(OUT / name, optimize=True)
        else: img.convert('RGB').save(OUT / name, quality=88)
        images.append({'uri': name}); textures.append({'source': len(images) - 1})
        mat['pbrMetallicRoughness']['baseColorTexture'] = {'index': len(textures) - 1}
    materials.append(mat); prims.append(prim)

skins = []
for s in g.get('skins', []):
    skins.append({**s, 'inverseBindMatrices': add(read(s['inverseBindMatrices']).astype(np.float32), 5126, 'MAT4')})
doc = {'asset': {'version': '2.0', 'generator': 'lattvikt.py, MakeHuman/ara3d-data (CC0)'},
       'extensionsUsed': ['KHR_mesh_quantization'], 'extensionsRequired': ['KHR_mesh_quantization'],
       'scene': 0, 'scenes': g['scenes'], 'nodes': g['nodes'], 'meshes': [{'name': 'rider', 'primitives': prims}],
       'skins': skins, 'materials': materials, 'textures': textures, 'images': images,
       'accessors': accessors, 'bufferViews': views, 'buffers': [{'uri': 'rider.bin', 'byteLength': len(out)}]}
(OUT / 'rider.bin').write_bytes(out)
(OUT / 'rider.gltf').write_text(json.dumps(doc, separators=(',', ':')))
for f in sorted(OUT.iterdir()): print(f.name, f.stat().st_size // 1024, 'kB')
