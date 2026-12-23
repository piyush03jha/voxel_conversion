import { ACCEPTED_FORMATS, isConversionSupported } from './compatibility'
import type { ModelFormat } from './compatibility'

export const QUEUE_NAME = 'model-conversion'
export { COMPRESSION_LEVELS } from './compatibility'
export type { CompressionLevel } from './compatibility'
import type { CompressionLevel } from './compatibility'
export interface ConversionJobData {
  targetBytes?: number
  storageBudgetBytes?: number
  bundleEntry?: string
  packageOutput?: boolean
  purpose?: 'preview' | 'conversion'
  inputKey: string
  outputKey: string
  inputFormat: ModelFormat
  outputFormat: ModelFormat
  originalBytes: number
  compression: CompressionLevel
  color: string | null
  etag: string
  expiresAt: number
}
export interface ConversionJobResult {
  outputBytes: number
  convertedBytes: number
  compressionApplied: boolean
  warning: string | null
}

export const WORKER_HEARTBEATS = 'formshift:worker-heartbeats:v8'
export const ACTIVE_INPUTS = ACCEPTED_FORMATS
export function isWorkerRoute(input: string, output: string): boolean {
  return ACTIVE_INPUTS.some((format) => format === input) && ACTIVE_INPUTS.some((format) => format === output) && isConversionSupported(input as ModelFormat, output as ModelFormat)
}

// Same hash slot as admission, so publishing cannot oversubscribe temporary storage.
export const reservedBytes = 'formshift:{sessions}:reserved-input-bytes'
export const cancelKey = (id:string) => 'formshift:{sessions}:cancel:'+id
export const reserveOutput = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end
local used = 0
for _,v in ipairs(redis.call('HVALS',KEYS[1])) do used = used + tonumber(v) end
if used + tonumber(ARGV[2]) > tonumber(ARGV[3]) then return 0 end
redis.call('HINCRBY',KEYS[1],ARGV[1],ARGV[2])
return 1`
