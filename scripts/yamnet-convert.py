# YAMNet (yamnet.h5) -> yamnet.bin: BatchNorm katlanmış, Float16
import sys, json, struct, h5py, numpy as np
src, dst = sys.argv[1], sys.argv[2]
f = h5py.File(src, 'r'); EPS = 1e-4
def g(n): return np.array(f[n])
def bn(prefix):
    b = g(f'{prefix}/{prefix}/beta:0'.replace('//','/')) if False else None
tensors = []
def add(name, arr): tensors.append((name, np.ascontiguousarray(arr, dtype=np.float32)))
def bnp(path):  # path like layer1/conv/bn
    base = f'{path}/{path}'
    beta, mean, var = g(base + '/beta:0'), g(base + '/moving_mean:0'), g(base + '/moving_variance:0')
    s = 1.0 / np.sqrt(var + EPS)
    return s, beta - mean * s
# layer1: kernel (3,3,1,32) -> [o][ky][kx]
k = g('layer1/conv/layer1/conv/kernel:0'); s, b = bnp('layer1/conv/bn')
add('l1.w', (k[:, :, 0, :] * s).transpose(2, 0, 1)); add('l1.b', b)
for i in range(2, 15):
    dk = g(f'layer{i}/depthwise_conv/layer{i}/depthwise_conv/depthwise_kernel:0')  # (3,3,C,1)
    s, b = bnp(f'layer{i}/depthwise_conv/bn')
    add(f'l{i}.dw', (dk[:, :, :, 0] * s).transpose(2, 0, 1)); add(f'l{i}.db', b)   # [c][ky][kx]
    pk = g(f'layer{i}/pointwise_conv/layer{i}/pointwise_conv/kernel:0')[0, 0]       # (Cin,Cout)
    s, b = bnp(f'layer{i}/pointwise_conv/bn')
    add(f'l{i}.pw', (pk * s).T); add(f'l{i}.pb', b)                                   # [o][c]
add('fc.w', g('logits/logits/kernel:0').T); add('fc.b', g('logits/logits/bias:0'))    # [521][1024]
manifest, off, blobs = [], 0, []
for n, a in tensors:
    h = a.astype(np.float16)
    manifest.append({'name': n, 'shape': list(a.shape), 'offset': off}); off += h.size * 2; blobs.append(h.tobytes())
hdr = json.dumps({'format': 'yamnet-f16-bnfold', 'source': 'yamnet.h5 (tensorflow/models, Apache-2.0)', 'tensors': manifest}).encode()
with open(dst, 'wb') as o:
    o.write(b'YAMN'); o.write(struct.pack('<I', len(hdr))); o.write(hdr)
    o.write(b'\0' * ((-(8 + len(hdr))) % 2)); [o.write(x) for x in blobs]
# Folded float32 copy for the numpy reference (same rounding as the bin)
np.savez('folded.npz', **{n: a.astype(np.float16).astype(np.float32) for n, a in tensors})
print('ok', off, 'bytes of weights', len(tensors), 'tensors')
