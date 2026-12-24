#!/usr/bin/env tsx
/**
 * 上传本地照片 / Live Photo 目录到 Cloudflare R2（S3 兼容 API）
 *
 * 用法：
 *   pnpm upload:r2                             # 默认上传 ~/Downloads/LivePhotos（自动优先上传 IMG_E* 编辑版）
 *   pnpm upload:r2 /path/to/photos             # 上传指定目录
 *   pnpm upload:r2 /path/to/photos --dry-run   # 仅预览筛选与上传计划，不实际上传
 *   pnpm upload:r2 /path/to/photos --force     # 强制覆盖已存在文件
 *   pnpm upload:r2 /path/to/photos --build     # 上传后自动执行 pnpm run build:manifest
 *   pnpm upload:r2 /path/to/photos --flat      # 扁平化上传（忽略子目录层级）
 *   pnpm upload:r2 /path/to/photos --keep-originals # 同时保留未编辑原图（默认跳过）
 */

import 'dotenv/config'

import type { Buffer } from 'node:buffer'
import { execSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const SUPPORTED_EXTS: Record<string, string> = {
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.dng': 'image/x-adobe-dng',
  '.arw': 'image/x-sony-arw',
  '.cr2': 'image/x-canon-cr2',
  '.cr3': 'image/x-canon-cr3',
  '.nef': 'image/x-nikon-nef',
  '.raf': 'image/x-fuji-raf',
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest()
}

function encodeS3Path(objectKey: string): string {
  return objectKey
    .split('/')
    .map(seg => encodeURIComponent(seg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/')
}

interface S3Config {
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  endpoint: string
  region: string
  prefix: string
}

async function signedS3Request(
  cfg: S3Config,
  method: 'HEAD' | 'PUT',
  objectKey: string,
  body?: Buffer,
  contentType?: string,
): Promise<Response> {
  const endpointUrl = new URL(cfg.endpoint)
  const host = endpointUrl.host
  const encodedBucket = encodeURIComponent(cfg.bucket)
  const encodedKey = encodeS3Path(objectKey)
  const canonicalUri = `/${encodedBucket}/${encodedKey}`
  const requestUrl = `${endpointUrl.origin}${canonicalUri}`

  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = body ? sha256Hex(body) : sha256Hex('')

  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  if (contentType) {
    headers['content-type'] = contentType
  }

  const sortedHeaderKeys = Object.keys(headers).sort()
  const canonicalHeaders = sortedHeaderKeys.map(k => `${k}:${headers[k]}\n`).join('')
  const signedHeaders = sortedHeaderKeys.join(';')

  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, cfg.region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const fetchHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    'Authorization': authorization,
  }
  if (contentType) {
    fetchHeaders['content-type'] = contentType
  }

  return fetch(requestUrl, {
    method,
    headers: fetchHeaders,
    body: body ? new Uint8Array(body) : undefined,
  })
}

const VIDEO_EXTS = new Set(['.mov', '.mp4'])

interface UploadItem {
  filePath: string
  relPath: string
}

function resolveUploadItems(
  files: string[],
  sourceDir: string,
  options: { flat: boolean, keepOriginals: boolean },
): { items: UploadItem[], filteredOut: string[] } {
  const byDir = new Map<string, string[]>()
  for (const filePath of files) {
    const dir = path.dirname(filePath)
    const list = byDir.get(dir) ?? []
    list.push(filePath)
    byDir.set(dir, list)
  }

  const items: UploadItem[] = []
  const filteredOut: string[] = []

  for (const [dir, dirFiles] of byDir) {
    const editedImages = new Set<string>()
    const editedVideos = new Set<string>()

    if (!options.keepOriginals) {
      for (const filePath of dirFiles) {
        const ext = path.extname(filePath).toLowerCase()
        const stem = path.basename(filePath, path.extname(filePath))
        const match = /^IMG_E(\d+)$/i.exec(stem)
        if (match) {
          if (VIDEO_EXTS.has(ext)) {
            editedVideos.add(match[1])
          }
          else {
            editedImages.add(match[1])
          }
        }
      }
    }

    for (const filePath of dirFiles) {
      const ext = path.extname(filePath).toLowerCase()
      const origExt = path.extname(filePath)
      const stem = path.basename(filePath, origExt)
      let targetName = path.basename(filePath)

      if (!options.keepOriginals) {
        const origMatch = /^IMG_(\d+)$/i.exec(stem)
        if (origMatch) {
          const num = origMatch[1]
          const isVideo = VIDEO_EXTS.has(ext)
          if (!isVideo && editedImages.has(num)) {
            filteredOut.push(filePath)
            continue
          }
          if (isVideo && editedVideos.has(num)) {
            filteredOut.push(filePath)
            continue
          }
          if (isVideo && !editedVideos.has(num) && editedImages.has(num)) {
            // 仅编辑了静态图、未生成 IMG_E*.mov 时，将原视频配对重命名为 IMG_E* 以保留 Live Photo
            targetName = `IMG_E${num}${ext}`
          }
        }
      }

      const relDir = options.flat ? '' : path.relative(sourceDir, dir).split(path.sep).join('/')
      const relPath = relDir ? `${relDir}/${targetName}` : targetName
      items.push({ filePath, relPath })
    }
  }

  return { items, filteredOut }
}

function walkFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue
    }
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath))
    }
    else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase()
      if (SUPPORTED_EXTS[ext]) {
        results.push(fullPath)
      }
    }
  }
  return results.sort()
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function main() {
  const args = process.argv.slice(2)
  const flags = new Set(args.filter(a => a.startsWith('--')))
  const positional = args.filter(a => !a.startsWith('--'))

  const force = flags.has('--force')
  const flat = flags.has('--flat')
  const runBuild = flags.has('--build')
  const dryRun = flags.has('--dry-run')
  const keepOriginals = flags.has('--keep-originals')

  const rawDir = positional[0] ?? path.join(os.homedir(), 'Downloads', 'LivePhotos')
  const sourceDir = rawDir.startsWith('~/') ? path.join(os.homedir(), rawDir.slice(2)) : path.resolve(rawDir)

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    console.error(`❌ 目录不存在: ${sourceDir}`)
    process.exit(1)
  }

  const requiredVars = ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_BUCKET_NAME', 'S3_ENDPOINT'] as const
  for (const name of requiredVars) {
    if (!process.env[name]) {
      console.error(`❌ .env 中缺少必要配置: ${name}`)
      process.exit(1)
    }
  }

  const prefix = (process.env.S3_PREFIX ?? '').replace(/^\/+|\/+$/g, '')
  const cfg: S3Config = {
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    bucket: process.env.S3_BUCKET_NAME!,
    endpoint: process.env.S3_ENDPOINT!.replace(/\/+$/, ''),
    region: process.env.S3_REGION || 'auto',
    prefix: prefix ? `${prefix}/` : '',
  }

  const files = walkFiles(sourceDir)
  if (files.length === 0) {
    console.log(`⚠️ 在 ${sourceDir} 中未找到支持的媒体文件`)
    return
  }

  const { items, filteredOut } = resolveUploadItems(files, sourceDir, { flat, keepOriginals })

  console.log(`📂 本地目录: ${sourceDir}`)
  console.log(`🪣 目标桶:   ${cfg.bucket}/${cfg.prefix}`)
  console.log(
    `📄 扫描文件: ${files.length} 个 → 计划上传 ${items.length} 个（已过滤未编辑原件 ${filteredOut.length} 个）\n`,
  )

  for (const skippedOrig of filteredOut) {
    console.log(`🧹 跳过未编辑原件（已优先选用编辑版）: ${path.relative(sourceDir, skippedOrig)}`)
  }
  if (filteredOut.length > 0) {
    console.log()
  }

  let uploaded = 0
  let skipped = 0
  let failed = 0

  for (const { filePath, relPath } of items) {
    const objectKey = `${cfg.prefix}${relPath}`
    const ext = path.extname(filePath).toLowerCase()
    const contentType = SUPPORTED_EXTS[ext] || 'application/octet-stream'
    const stat = fs.statSync(filePath)

    if (dryRun) {
      console.log(
        `🔍 [dry-run] ${path.relative(sourceDir, filePath)} -> ${objectKey} (${formatBytes(stat.size)}, ${contentType})`,
      )
      continue
    }

    if (!force) {
      const headRes = await signedS3Request(cfg, 'HEAD', objectKey)
      if (headRes.ok) {
        const remoteLen = Number(headRes.headers.get('content-length') || -1)
        if (remoteLen === stat.size) {
          console.log(`⏭️  跳过（已存在）: ${objectKey} (${formatBytes(stat.size)})`)
          skipped++
          continue
        }
      }
    }

    const body = fs.readFileSync(filePath)
    const putRes = await signedS3Request(cfg, 'PUT', objectKey, body, contentType)
    if (putRes.ok) {
      console.log(`✅ 上传成功: ${objectKey} (${formatBytes(stat.size)}, ${contentType})`)
      uploaded++
    }
    else {
      const errText = await putRes.text()
      console.error(`❌ 上传失败: ${objectKey} -> HTTP ${putRes.status} ${errText}`)
      failed++
    }
  }

  console.log(`\n🎉 完成！上传 ${uploaded} 个，跳过 ${skipped} 个，失败 ${failed} 个。`)

  if (failed > 0) {
    process.exit(1)
  }

  if (runBuild) {
    console.log('\n🔄 正在自动执行 pnpm run build:manifest ...\n')
    execSync('pnpm run build:manifest', { stdio: 'inherit' })
  }
}

main().catch((err) => {
  console.error('❌ 上传脚本异常:', err)
  process.exit(1)
})
