'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {TextDecoder}=require('node:util');
const {Script}=require('node:vm');
const {crc32}=require('node:zlib');
const {verifySite}=require('./site.cjs');
const {sha}=require('./policy.cjs');
const {parseUniqueJson}=require('../static-html-readonly-lib.cjs');

const revision='sha256-[0-9a-f]{64}';
const snapshotPath=new RegExp('^data/snapshots/'+revision+
  '/(?:(?:manifest|revision|release-list|kamipara-dashboard|member-analytics)\\.json|songs/S[0-9]{3}\\.json|releases/R[0-9]{4}\\.json|events/EV[0-9]{4}\\.json)$');
const pages=new Set([...require('./public-archive-paths.json'),...require('./public-card-tools.json')]);
// These exact retained manifests predate the two-Revision format.
const legacyManifests=new Map([
  ['sha256-50b01d81cee64f91b579e299bec7706c767808501dc26a981cd9a221ca5fb546','11bc1531cd46cbe4da866f9fb2451bd67cba3eee6c149dff65de728e09deb8d9'],
  ['sha256-92b49043f4c4f5c149387e34ad0d4e35ff81e2b0ad425d97a88abe1ffa5b3e1c','cbe03a106672d21e7c66cbe0f04a8d5c863bc103139161f61b142ff305a80fad'],
  ['sha256-da598abe491b017761e8f97706da6c1bd4d05fc46fbd9a6d4a6bcee86dbbef54','fbd867f04c56f0c86c3a1025ae3c7fc8eafdc9fb1ac4b8f8fb1c9ad734e9f8db'],
  ['sha256-fa43755a249789fc616d8cebf0910880091df8aaaa613bbdde6760a98bf2fe55','b034509e836be3c2c69d61346d57e3b26a49df4d0eda62f2ebe937bacf916ad4']
]);
const archivePath=relative=>pages.has(relative) || snapshotPath.test(relative) ||
  /^(?:song\/S\d{3}|release\/R\d{4}|share\/song\/S\d{3}|share\/event\/EV\d{4})\.html$/.test(relative) ||
  /^data\/release-sidecars\/R\d{4}\.json$/.test(relative);
const privateField=/^(?:authorization|proxyAuthorization|(?:access|refresh|auth|id|source|frozen|github)token|password|passwd|credential(?:s|file)?|clientSecret|privateKey|signingKey|cookie|setCookie|scriptPropert(?:y|ies)|spreadsheetId|rawRows|rawResponse|fixedInput|scriptId|responseBody|requestHeaders|googleCredentials)$/i;
const exposure=[
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /(?:^|[\s"'=,(>])(?:[A-Z]:[\\/]|\\\\[A-Za-z0-9.-]+[\\/]|\/(?:Users|home|private|var\/folders|tmp)\/|file:\/{2,})/im,
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ya29\.[A-Za-z0-9._-]{20,}|AKIA[A-Z0-9]{16})\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bMUSDB_(?:DIRECT_(?:STATE|KEY)|FROZEN_SOURCE|SYNC_SIGNING_KEY|ARCHIVE_WRITER_TOKEN)(?:_[A-Z0-9]+)*\b|https:\/\/script\.google\.com\/(?:home\/projects|macros\/d)\//i,
  /(?:^|\n|>)HTTP\/[0-9.]+\s+[1-5]\d\d\b|\b(?:Authorization|X-API-Key|Set-Cookie):\s+[^\s]+/im,
  /["']?(?:api[_-]?key|password|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*["'][A-Za-z0-9_.+/=-]{12,}["']/i
];

function inspectJson(value,relative,bytes) {
  const narrow={
    'data/current.json':['revision','outputRevision','dataRevision','basePath','manifest'],
    'data/sync-files.json':['schemaVersion','files'],
    'data/sync-release.json':['schemaVersion','dataRevision','outputRevision','planId','sourceSha','fingerprint','sourceImageSha256',
      'runId','runNumber','runUrl','generatedAt','state','previousVerified','filesManifestSha256','currentSha256','snapshotManifestSha256','checks']
  };
  const keys=Object.keys(value??{});
  assert.ok(value && typeof value==='object','Public JSON requires an object or array');
  if(Object.hasOwn(narrow,relative))assert.ok(!Array.isArray(value) && keys.every(key=>narrow[relative].includes(key)),
    'Unexpected public ledger field '+relative);
  if(relative==='data/sync-files.json')assert.ok(Array.isArray(value.files) && value.files.every(row=>
    Object.keys(row).sort().join(',')==='bytes,path,sha256' && archivePath(row.path) &&
    Number.isSafeInteger(row.bytes) && row.bytes>=0 && /^[a-f0-9]{64}$/.test(row.sha256)),
  'Invalid public file inventory');
  if(relative==='data/current.json')assert.ok(value.revision===value.outputRevision &&
    new RegExp('^'+revision+'$').test(value.dataRevision??'') && new RegExp('^'+revision+'$').test(value.outputRevision??'') &&
    value.manifest==='./'+value.outputRevision+'/manifest.json','Invalid public current pointer');
  if(/^data\/snapshots\/[^/]+\/manifest\.json$/.test(relative)){
    const fields=['revision','outputRevision','dataRevision','generatedAt','counts','hashes','releaseList','kamiparaDashboard',
      'eventsGeneratedAt','memberAnalytics'];
    const snapshot=relative.split('/')[2];
    const modern=value.outputRevision===snapshot && new RegExp('^'+revision+'$').test(value.dataRevision??'');
    const legacy=value.outputRevision===undefined && value.dataRevision===undefined && legacyManifests.get(snapshot)===sha(bytes);
    assert.ok(!Array.isArray(value) && keys.every(key=>fields.includes(key)) &&
      value.revision===snapshot && (modern || legacy) &&
      value.counts?.songs===117 && value.counts?.releases===114 && value.hashes && typeof value.hashes==='object',
    'Invalid public snapshot manifest');
  }
  if(/^data\/snapshots\/.+\/(?:songs|releases|events)\//.test(relative)){
    assert.equal(keys.sort().join(','),'data,snapshot','Unexpected snapshot envelope '+relative);
    assert.ok(value.data && typeof value.data==='object' && value.snapshot && typeof value.snapshot==='object',
      'Invalid snapshot envelope '+relative);
  }
  function visit(item) {
    if(typeof item==='string')assert.ok(!exposure.some(re=>re.test(item)),'Nonpublic JSON value '+relative);
    if(item && typeof item==='object')for(const [key,val] of Object.entries(item)){
      assert.ok(!privateField.test(key.replace(/[-_]/g,'')),'Nonpublic JSON field '+relative);
      visit(val);
    }
  }
  visit(value);
}

function inspectPng(bytes) {
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a','Invalid PNG signature');
  let offset=8, header=false, pixels=false;
  while(offset+12<=bytes.length){
    const size=bytes.readUInt32BE(offset), type=bytes.toString('ascii',offset+4,offset+8);
    const next=offset+12+size;
    assert.ok(next<=bytes.length,'Truncated PNG');
    assert.equal(crc32(bytes.subarray(offset+4,next-4)),bytes.readUInt32BE(next-4),'Invalid PNG chunk checksum');
    if(!header){
      assert.ok(type==='IHDR' && size===13 && bytes.readUInt32BE(offset+8)>0 && bytes.readUInt32BE(offset+12)>0,'Invalid PNG header');
      header=true;
    } else if(type==='IDAT')pixels=true;
    else if(type==='IEND'){
      assert.ok(pixels && size===0 && next===bytes.length,'Invalid PNG end');
      return;
    } else assert.ok(['PLTE','tRNS'].includes(type) && !pixels,'Unexpected PNG metadata or format');
    offset=next;
  }
  throw new Error('Incomplete PNG');
}

function inspectPublicFile(relative,bytes) {
  assert.ok(archivePath(relative),'Unapproved public archive path '+relative);
  if(relative.endsWith('.png'))return inspectPng(bytes);
  if(relative==='.nojekyll')return assert.ok(bytes.length===0 || bytes.equals(Buffer.from('\n')) ||
    bytes.equals(Buffer.from('\r\n')),'Unexpected .nojekyll contents');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  assert.ok(text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text),'Invalid public text format '+relative);
  assert.ok(!exposure.some(pattern=>pattern.test(text)),'Nonpublic text in '+relative);
  if(/\.(?:json|webmanifest)$/.test(relative)){
    let value;
    try{value=parseUniqueJson(text);}catch{throw new Error('Invalid public JSON '+relative);}
    return inspectJson(value,relative,bytes);
  }
  if(relative.endsWith('.html'))assert.ok(/^\s*<!doctype html\b[\s\S]*<html\b[\s\S]*<\/html>\s*$/i.test(text),'Invalid public HTML '+relative);
  if(relative.endsWith('.xml'))assert.ok(/^\s*(?:<\?xml[^>]*>\s*)?<(urlset|sitemapindex)\b[\s\S]*<\/\1>\s*$/.test(text),'Invalid sitemap XML');
  if(relative.endsWith('.svg'))assert.ok(/^\s*(?:<\?xml[^>]*>\s*)?<svg\b[\s\S]*<\/svg>\s*$/i.test(text) &&
    !/<!DOCTYPE|<!ENTITY|<(?:script|foreignObject)\b|\bon[a-z]+\s*=/i.test(text),'Invalid public SVG');
  if(relative.endsWith('.js')){
    assert.ok(/^\s*(?:\/\/|\/\*|['"]use strict['"]|(?:async\s+)?function\b|(?:const|let|var|class|export|import)\b|[(!;]|(?:window|globalThis|document)\.)/.test(text),
      'Invalid public JavaScript '+relative);
    try{new Script(text);}catch{
      try{
        const env={...process.env};
        delete env.NODE_OPTIONS;
        execFileSync(process.execPath,['--input-type=module','--check'],{input:text,timeout:10000,windowsHide:true,
          stdio:['pipe','ignore','ignore'],env});
      }catch{throw new Error('Invalid public JavaScript '+relative);}
    }
  }
  if(relative.endsWith('.css'))assert.ok(/^\s*(?:\/\*|@(?:charset|import|layer|font-face|media|supports|keyframes)\b|[^<>{}]+{)/.test(text),
    'Invalid public CSS '+relative);
  if(relative==='CNAME')assert.match(text.trim(),/^mus-song-db\.com$/,'Unexpected CNAME');
  if(relative==='robots.txt')assert.ok(/^\s*(?:#|User-agent:)/i.test(text),'Invalid robots file');
}

function inspectZip(filename,python=process.env.MUSDB_ARCHIVE_PYTHON||'python3') {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'musdb-publication-'));
  try {
    execFileSync(python,['-c',`
import pathlib, re, stat, sys, zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    members = archive.infolist()
    names = {}
    if len(members) > 100000 or sum(item.file_size for item in members) > 930 * 1024**2:
        raise ValueError('Archive limits exceeded')
    for item in members:
        name = item.filename.rstrip('/')
        parts = name.split('/')
        key = name.casefold()
        mode = stat.S_IFMT(item.external_attr >> 16)
        if (key in names or item.filename != item.orig_filename or not re.fullmatch(r'[A-Za-z0-9_./-]+', name)
                or (name != '.nojekyll' and any(part.startswith('.') for part in parts))
                or any(not part or part.endswith('.') or pathlib.PureWindowsPath(part).is_reserved() for part in parts)
                or item.flag_bits & 1 or mode not in (0, stat.S_IFDIR if item.is_dir() else stat.S_IFREG)):
            raise ValueError('Unsafe archive member')
        names[key] = (name, item.is_dir())
    visited = {}
    for key, (name, directory) in names.items():
        if directory:
            continue
        parts = name.split('/')
        for i in range(1, len(parts)):
            parent = '/'.join(parts[:i])
            canonical = parent.casefold()
            if ((canonical in visited and visited[canonical] != parent)
                    or (canonical in names and names[canonical] != (parent, True))):
                raise ValueError('Ambiguous parent path')
            visited[canonical] = parent
    if any(directory and key not in visited for key, (_, directory) in names.items()):
        raise ValueError('Unexpected empty directory')
    archive.extractall(pathlib.Path(sys.argv[2]))
`,filename,directory],{timeout:120_000,stdio:'ignore',windowsHide:true});
    let site;
    try{site=verifySite(directory);}catch{throw new Error('ZIP inventory or public package verification failed');}
    for(const {path:relative} of site.rows){
      assert.ok(archivePath(relative),'Unapproved public archive path '+relative);
      inspectPublicFile(relative,fs.readFileSync(path.join(directory,relative)));
    }
    return site;
  } finally {
    fs.rmSync(directory,{recursive:true,force:true});
  }
}

module.exports={inspectZip,inspectPublicFile};
