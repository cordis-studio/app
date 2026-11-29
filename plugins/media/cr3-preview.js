import { Cr2PreviewError, sanitizeCr2Jpeg } from './cr2-preview.js'

// Only Canon's moov/UUID/THMB JPEG is supported. PRVW, tracks, arbitrary UUIDs
// and untyped JPEG scans are deliberately ignored. The caller supplies one
// already-authorised, confined SFTP handle and closes it after use.
const canonUuid=Buffer.from('85c0b687820f11e08111f4ce462b6a48','hex')
const maxBytes=512*1024,maxBoxCount=64,maxReads=128,maxMetadata=64*1024,chunk=64*1024,maxDimension=320
const invalid=()=>{throw new Cr2PreviewError()}

function jpegDimensions(data){
  let pos=2,markers=0
  while(pos<data.length){
    if(++markers>4096 || data[pos]!==0xff)invalid()
    while(pos<data.length&&data[pos]===0xff)pos++
    if(pos>=data.length)invalid()
    const marker=data[pos++]
    if(marker===0xd9||marker===0xda||pos+2>data.length)invalid()
    const length=data.readUInt16BE(pos),end=pos+length
    if(length<2||end>data.length)invalid()
    if([0xc0,0xc1,0xc2].includes(marker)){
      if(length<8)invalid()
      return {height:data.readUInt16BE(pos+3),width:data.readUInt16BE(pos+5)}
    }
    pos=end
  }
  invalid()
}

export async function readCr3Thumbnail(reader,{signal,recheck}){
  if(!reader || !Number.isSafeInteger(reader.size) || reader.size<16 || typeof reader.readAt!=='function' ||
      typeof reader.verify!=='function' || !(signal instanceof AbortSignal) || typeof recheck!=='function')invalid()
  let reads=0,metadata=0,boxes=0,checkedAt=Date.now()
  const within=(offset,length)=>Number.isSafeInteger(offset)&&Number.isSafeInteger(length)&&offset>=0&&length>=0&&
    length<=reader.size&&offset<=reader.size-length
  async function read(offset,length,meta=true){
    signal.throwIfAborted()
    if(!within(offset,length)||length>chunk||++reads>maxReads)invalid()
    if(meta && (metadata+=length)>maxMetadata)invalid()
    const value=await reader.readAt(offset,length)
    signal.throwIfAborted()
    if(!(value instanceof Uint8Array)||value.byteLength!==length)invalid()
    if(Date.now()-checkedAt>=2000){await recheck();signal.throwIfAborted();checkedAt=Date.now()}
    return Buffer.from(value)
  }
  const ftyp=await read(0,16)
  if(ftyp.toString('ascii',4,8)!=='ftyp'||ftyp.toString('ascii',8,12)!=='crx '||
      ftyp.readUInt32BE(0)<16||ftyp.readUInt32BE(0)>reader.size)invalid()
  async function walk(start,end,depth,mode){
    if(depth>2)invalid()
    let pos=start
    while(pos<end){
      signal.throwIfAborted()
      if(++boxes>maxBoxCount||end-pos<8)invalid()
      const header=await read(pos,8),type=header.toString('ascii',4,8)
      let size=header.readUInt32BE(0),headerSize=8
      if(size===1){
        if(end-pos<16)invalid()
        const extended=(await read(pos+8,8)).readBigUInt64BE(0)
        if(extended>BigInt(Number.MAX_SAFE_INTEGER))invalid()
        size=Number(extended);headerSize=16
      }else if(size===0){if(depth!==0)invalid();size=end-pos}
      if(size<headerSize||size>end-pos)invalid()
      const body=pos+headerSize,boxEnd=pos+size
      if(depth===0&&type==='moov'){
        const found=await walk(body,boxEnd,1,'moov');if(found)return found
      }else if(mode==='moov'&&type==='uuid'){
        if(boxEnd-body<16)invalid()
        const id=await read(body,16)
        if(id.equals(canonUuid)){
          const found=await walk(body+16,boxEnd,2,'canon');if(found)return found
        }
      }else if(mode==='canon'&&type==='THMB'){
        // LibRaw's Canon THMB layout uses the ordinary 8-byte box header and
        // a 16-byte thumbnail header before the JPEG payload.
        if(headerSize!==8||boxEnd-body<28)invalid()
        const info=await read(body,16),width=info.readUInt16BE(4),height=info.readUInt16BE(6)
        const offset=body+16,length=boxEnd-offset
        if(!width||!height||width>maxDimension||height>maxDimension||length<12||length>maxBytes||!within(offset,length))invalid()
        const pieces=[]
        try{
          for(let at=0;at<length;at+=chunk)pieces.push(await read(offset+at,Math.min(chunk,length-at),false))
          const jpeg=Buffer.concat(pieces,length)
          try{
            await reader.verify();await recheck();signal.throwIfAborted()
            const output=sanitizeCr2Jpeg(jpeg)
            const actual=jpegDimensions(output)
            if(actual.width!==width||actual.height!==height)invalid()
            return output
          }finally{jpeg.fill(0)}
        }finally{for(const piece of pieces)piece.fill(0)}
      }
      pos=boxEnd
    }
    return null
  }
  const result=await walk(0,reader.size,0,'root')
  if(!result)invalid()
  return result
}
