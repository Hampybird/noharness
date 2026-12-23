import React from "react"
import { Box, Text } from "ink"
import { BUILD_STAMP } from "../build-stamp.js"
import { bannerTagline } from "../i18n.js"

// ── 启动 banner（v0.1 氛围补丁，克制路线：无 I/O、无动画、零 props）──
// 双渐变条首尾成环：上条 cyan→pink，下条反向 pink→cyan，扣"循环是主轴"。
// braille 全密度块 ⣿ 保证等宽对齐；三段插值 cyan #34e0ff → violet #8b5cf6 → pink #f04e9b。

type RGB = [number, number, number]

const STOPS: RGB[] = [
  [0x34, 0xe0, 0xff], // cyan
  [0x8b, 0x5c, 0xf6], // violet
  [0xf0, 0x4e, 0x9b], // pink
]

const BAR_WIDTH = 46

function gradient(t: number): string {
  const seg = t < 0.5 ? 0 : 1
  const u = t < 0.5 ? t * 2 : (t - 0.5) * 2
  const a = STOPS[seg]!
  const b = STOPS[seg + 1]!
  const ch = (n: number) =>
    Math.round(a[n] + (b[n] - a[n]) * u)
      .toString(16)
      .padStart(2, "0")
  return `#${ch(0)}${ch(1)}${ch(2)}`
}

function Bar({ reversed = false }: { reversed?: boolean }): React.ReactElement {
  return (
    <Text>
      {Array.from({ length: BAR_WIDTH }, (_, i) => {
        const t = i / (BAR_WIDTH - 1)
        return (
          <Text key={i} color={gradient(reversed ? 1 - t : t)}>
            ⣿
          </Text>
        )
      })}
    </Text>
  )
}

export function Banner(): React.ReactElement {
  return (
    <Box flexDirection="column" paddingLeft={1} marginTop={1} marginBottom={1}>
      <Bar />
      <Box marginTop={1} marginBottom={1}>
        <Text>
          <Text color="#34e0ff">▸ </Text>
          <Text bold>noharness</Text>
          <Text dimColor> {bannerTagline()}</Text>
          <Text dimColor>  [build {BUILD_STAMP}]</Text>
        </Text>
      </Box>
      <Bar reversed />
    </Box>
  )
}
