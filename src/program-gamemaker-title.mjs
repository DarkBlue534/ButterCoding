// Reads structured GameMaker IFF metadata from data.win, never game logic.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export function readGmTitleStrings(file) {
  const fd = openSync(file, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 0xffffffff + 8) return [];
    function read(at,n) {
      if (at < 0 || n < 0 || at + n > st.size) return null;
      const b = Buffer.alloc(n);
      return readSync(fd,b,0,n,at) === n ? b : null;
    }
    const header = read(0,8);
    if (header?.toString('ascii',0,4) !== 'FORM' || header.readUInt32LE(4)+8 !== st.size) return [];
    let at = 8, general = null, strings = null, sections = 0;
    while (at + 8 <= st.size && ++sections <= 1024) {
      const chunk = read(at,8);
      if (!chunk) return [];
      const kind = chunk.toString('ascii',0,4), n = chunk.readUInt32LE(4), start = at+8, end = start+n;
      if (end > st.size || !/^[A-Z0-9]{4}$/u.test(kind)) return [];
      if (kind === 'GEN8') { if (general || n < 104) return []; general = read(start,104); }
      if (kind === 'STRG') { if (strings || n < 4) return []; strings={start,end}; }
      at=end;
    }
    if (!general || !strings || at !== st.size) return [];
    const count = read(strings.start,4)?.readUInt32LE(0);
    if (!count || count>250000 || strings.start+4+count*4>strings.end) return [];
    const pointers = read(strings.start+4,count*4);
    if (!pointers) return [];
    const wanted = new Map([[general.readUInt32LE(100)-4,'displayName'],[general.readUInt32LE(40)-4,'internalName']]);
    if (general.readUInt32LE(100) === general.readUInt32LE(40)) wanted.set(general.readUInt32LE(100)-4,'displayName');
    const result=[];
    for (let i=0; i<count; i++) {
      const p=pointers.readUInt32LE(i*4), field=wanted.get(p);
      if (!field || p<strings.start+4+count*4 || p+4>strings.end) continue;
      const length=read(p,4)?.readUInt32LE(0);
      if (!length||length>600||p+5+length>strings.end) continue;
      const value=read(p+4,length+1);
      if (!value||value[length]!==0||value.subarray(0,length).includes(0)) continue;
      try { result.push({field,title:new TextDecoder('utf-8',{fatal:true}).decode(value.subarray(0,length))});wanted.delete(p); } catch {}
    }
    return result;
  } finally { closeSync(fd); }
}
