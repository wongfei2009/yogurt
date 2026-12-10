import * as OpenCC from 'opencc-js/cn2t'

/**
 * Cantonese as Hong Kong writes it: Qwen3-ASR writes Cantonese in Simplified characters (下个礼拜), and Hong Kong reads
 * Traditional with its own variants (下個禮拜). OpenCC's mainland-to-Hong Kong tables (opencc-js, MIT and Apache-2.0),
 * built the first time a Cantonese line is read.
 */
let convert: ((text: string) => string) | undefined
export function toHongKong(text: string): string {
  convert ??= OpenCC.Converter({ from: 'cn', to: 'hk' })
  return convert(text)
}
