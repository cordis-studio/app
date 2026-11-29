// CR2 previews are untrusted. Only declared TIFF IFD ranges from the same
// already-authorised open handle are read; no filename or JPEG scanning.
export class Cr2PreviewError extends Error {
  constructor(code = 'unsupported_media_type', status = 415) { super(code); this.code = code; this.status = status }
}
const invalid = () => { throw new Cr2PreviewError() }
const limit = 8 * 1024 * 1024, chunk = 64 * 1024, maxEntries = 128, maxReads = 192
const tags = new Set([0x0103, 0x0111, 0x0112, 0x0117, 0x0201, 0x0202])

function orientationSegment(value) {
  if (!value || value === 1) return Buffer.alloc(0)
  const data = Buffer.alloc(36)
  Buffer.from([0xff,0xe1,0,34,0x45,0x78,0x69,0x66,0,0,0x49,0x49,42,0,8,0,0,0,1,0,
    0x12,0x01,3,0,1,0,0,0,0,0,0,0,0,0,0,0]).copy(data)
  data.writeUInt16LE(value,28)
  return data
}
function exifOrientation(data) {
  if (data.length < 14 || !data.subarray(0,6).equals(Buffer.from([0x45,0x78,0x69,0x66,0,0]))) return undefined
  const t = data.subarray(6), little=t[0]===0x49 && t[1]===0x49
  if (!little && !(t[0]===0x4d && t[1]===0x4d)) invalid()
  const u16=p=>little?t.readUInt16LE(p):t.readUInt16BE(p), u32=p=>little?t.readUInt32LE(p):t.readUInt32BE(p)
  if (u16(2)!==42) invalid()
  const start=u32(4)
  if (start>t.length-2) invalid()
  const count=u16(start)
  if (count>maxEntries || start+2+count*12+4>t.length) invalid()
  let result
  for (let i=0;i<count;i++) {
    const pos=start+2+i*12
    if(u16(pos)!==0x0112)continue
    if(result!==undefined || u16(pos+2)!==3 || u32(pos+4)!==1)invalid()
    result=u16(pos+8)
    if(result<1 || result>8)invalid()
  }
  return result
}

// Strict JPEG structure gate, not a decoder: only baseline/extended/progressive
// Huffman JPEG is accepted; APP/COM metadata is discarded and a minimal EXIF
// orientation is regenerated. The browser remains the JPEG decoder, exactly as
// for the existing photo-content route. No bytes after EOI are returned.
export function sanitizeCr2Jpeg(data, outerOrientation) {
  if (!Buffer.isBuffer(data) || data.length<12 || data.length>limit || data[0]!==0xff || data[1]!==0xd8) invalid()
  let pos=2, frame, scans=0, dqt=0, dht=0, jpegOrientation, jfif=false, adobe, count=0
  const parts=[Buffer.from([0xff,0xd8])]
  while(pos<data.length) {
    if (++count>4096 || data[pos]!==0xff) invalid()
    const start=pos
    while(pos<data.length && data[pos]===0xff)pos++
    if(pos>=data.length)invalid()
    const marker=data[pos++]
    if(marker===0xd9){
      // CR2's declared preview range may contain additional JPEGs or other
      // bytes after the first complete image. Never return any such tail.
      if(!frame || !scans || !dqt || !dht)invalid()
      if(outerOrientation!==undefined && jpegOrientation!==undefined && outerOrientation!==jpegOrientation)invalid()
      if(frame.components===4 && !adobe)invalid()
      const prefix=[]
      if(jfif) prefix.push(Buffer.from([0xff,0xe0,0,16,0x4a,0x46,0x49,0x46,0,1,1,0,0,1,0,1,0,0]))
      if(adobe) prefix.push(adobe)
      prefix.push(orientationSegment(outerOrientation ?? jpegOrientation))
      const result=Buffer.concat([parts[0],...prefix,...parts.slice(1),Buffer.from([0xff,0xd9])])
      if(result.length>limit)invalid()
      return result
    }
    if(marker===0x00 || marker===0xd8 || marker===0x01 || marker>=0xd0 && marker<=0xd7 || pos+2>data.length)invalid()
    const length=data.readUInt16BE(pos), end=pos+length
    if(length<2 || end>data.length)invalid()
    const payload=data.subarray(pos+2,end)
    if(marker>=0xe0 && marker<=0xef || marker===0xfe){
      if(marker===0xe0 && payload.length>=14 && payload.subarray(0,5).equals(Buffer.from('JFIF\0','binary')))jfif=true
      if(marker===0xee && payload.length===12 && payload.subarray(0,5).equals(Buffer.from('Adobe'))) {
        if(adobe || payload[11]>2)invalid()
        adobe=Buffer.concat([Buffer.from([0xff,0xee,0,14]),payload])
      }
      if(marker===0xe1 && payload.length>=6 && payload.subarray(0,6).equals(Buffer.from('Exif\0\0','binary'))){
        const value=exifOrientation(payload)
        if(value!==undefined){if(jpegOrientation!==undefined)invalid();jpegOrientation=value}
      }
    } else if ([0xc0,0xc1,0xc2].includes(marker)) {
      if(frame || payload.length<6 || payload[0]!==8)invalid()
      const h=payload.readUInt16BE(1),w=payload.readUInt16BE(3),components=payload[5]
      if(!w||!h||w*h>40_000_000 || ![1,3,4].includes(components) || payload.length!==6+3*components)invalid()
      const ids=new Set()
      for(let i=0;i<components;i++){
        const id=payload[6+i*3], sampling=payload[7+i*3], table=payload[8+i*3]
        if(ids.has(id) || !(sampling>>4) || (sampling>>4)>4 || !(sampling&15) || (sampling&15)>4 || table>3)invalid()
        ids.add(id)
      }
      frame={components,ids,progressive:marker===0xc2};parts.push(data.subarray(start,end))
    } else if(marker===0xdb){
      let i=0
      while(i<payload.length){const spec=payload[i++],precision=spec>>4;if(precision>1 || (spec&15)>3 || i+64*(precision+1)>payload.length)invalid();i+=64*(precision+1);dqt++}
      if(!i)invalid();parts.push(data.subarray(start,end))
    } else if(marker===0xc4){
      let i=0
      while(i<payload.length){
        const spec=payload[i++];if((spec>>4)>1 || (spec&15)>3 || i+16>payload.length)invalid()
        let n=0,left=1;for(let k=0;k<16;k++){const c=payload[i+k];n+=c;left=left*2-c;if(left<0)invalid()}
        i+=16;if(n<1 || n>256 || i+n>payload.length)invalid();i+=n;dht++
      }
      if(!i)invalid();parts.push(data.subarray(start,end))
    } else if(marker===0xdd){
      if(payload.length!==2)invalid();parts.push(data.subarray(start,end))
    } else if(marker===0xda){
      if(!frame || payload.length<4)invalid()
      const n=payload[0];if(n<1 || n>frame.components || payload.length!==1+2*n+3)invalid()
      const seen=new Set()
      for(let i=0;i<n;i++){const id=payload[1+2*i],tables=payload[2+2*i];if(!frame.ids.has(id)||seen.has(id)||(tables>>4)>3||(tables&15)>3)invalid();seen.add(id)}
      const ss=payload[1+2*n],se=payload[2+2*n],aa=payload[3+2*n]
      if(ss>se || se>63 || (aa>>4)>13 || (aa&15)>13 || !frame.progressive && (ss!==0 || se!==63 || aa!==0))invalid()
      parts.push(data.subarray(start,end));scans++;pos=end
      const scanStart=pos
      while(pos<data.length){
        if(data[pos]!==0xff){pos++;continue}
        let next=pos+1;while(next<data.length && data[next]===0xff)next++
        if(next>=data.length)invalid()
        const byte=data[next]
        if(byte===0 || byte>=0xd0 && byte<=0xd7){pos=next+1;continue}
        break
      }
      if(pos===scanStart || pos>=data.length)invalid()
      parts.push(data.subarray(scanStart,pos));continue
    } else invalid()
    pos=end
  }
  invalid()
}

export async function readCr2Preview(reader,{signal,recheck}) {
  if(!reader || !Number.isSafeInteger(reader.size) || reader.size<16 || typeof reader.readAt!=='function' ||
      typeof reader.verify!=='function' || !(signal instanceof AbortSignal) || typeof recheck!=='function')invalid()
  let calls=0, bytes=0, checkedAt=Date.now()
  const within=(off,len)=>Number.isSafeInteger(off)&&Number.isSafeInteger(len)&&off>=0&&len>=0&&len<=reader.size&&off<=reader.size-len
  async function read(off,len){
    signal.throwIfAborted()
    if(!within(off,len)||len>chunk||++calls>maxReads)invalid()
    const value=await reader.readAt(off,len)
    signal.throwIfAborted()
    if(!(value instanceof Uint8Array)||value.byteLength!==len)invalid()
    bytes+=len
    if(bytes>=1024*1024 || Date.now()-checkedAt>=2000){await recheck();signal.throwIfAborted();bytes=0;checkedAt=Date.now()}
    return Buffer.from(value)
  }
  const header=await read(0,16), little=header[0]===0x49&&header[1]===0x49
  if(!little&&!(header[0]===0x4d&&header[1]===0x4d))invalid()
  const u16=(b,p)=>little?b.readUInt16LE(p):b.readUInt16BE(p),u32=(b,p)=>little?b.readUInt32LE(p):b.readUInt32BE(p)
  if(u16(header,2)!==42 || !header.subarray(8,12).equals(Buffer.from([0x43,0x52,2,0])))invalid()
  async function directory(offset){
    if(offset<16 || !within(offset,2))invalid()
    const count=u16(await read(offset,2),0);if(count>maxEntries)invalid()
    const values=await read(offset+2,count*12+4), found=new Map()
    for(let i=0;i<count;i++){
      const pos=i*12,tag=u16(values,pos);if(!tags.has(tag))continue
      if(found.has(tag))invalid()
      const type=u16(values,pos+2),n=u32(values,pos+4)
      if(n!==1 || ([0x0103,0x0112].includes(tag)?type!==3:type!==4))invalid()
      const value=type===3?u16(values,pos+8):u32(values,pos+8)
      if(tag===0x0112 && (value<1 || value>8))invalid()
      found.set(tag,value)
    }
    return {found,next:u32(values,count*12)}
  }
  const start=u32(header,4),first=await directory(start)
  if(first.next===start)invalid()
  async function preview(offset,length){
    const pieces=[]
    try {
      for(let at=0;at<length;at+=chunk)pieces.push(await read(offset+at,Math.min(chunk,length-at)))
      const jpeg=Buffer.concat(pieces,length)
      try { await reader.verify(); await recheck();signal.throwIfAborted();return sanitizeCr2Jpeg(jpeg,first.found.get(0x0112)) }
      finally { jpeg.fill(0) }
    } finally { for(const part of pieces)part.fill(0) }
  }
  const valid=(offset,length)=>length>=12&&length<=limit&&within(offset,length)
  const main=first.found
  if(main.has(0x0111)!==main.has(0x0117))invalid()
  if(main.has(0x0111)&&[6,7].includes(main.get(0x0103))){
    const offset=main.get(0x0111),length=main.get(0x0117)
    // An unusable declaration is never read; a valid IFD1 may still provide
    // a smaller embedded image. I/O, authority and JPEG errors are not hidden.
    if(valid(offset,length))return preview(offset,length)
  }
  if(first.next){
    const second=await directory(first.next),m=second.found
    if(second.next===first.next || second.next===start || m.has(0x0201)!==m.has(0x0202))invalid()
    if(m.has(0x0201)&&[6,7].includes(m.get(0x0103))){
      const offset=m.get(0x0201),length=m.get(0x0202)
      if(valid(offset,length))return preview(offset,length)
    }
  }
  invalid()
}
