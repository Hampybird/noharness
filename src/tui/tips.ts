// 实用提示文案库：running 期间每 10s 随机换一条（不与当前重复），亮紫 spinner 打头，
// 展示在状态栏与输入框之间（App.tsx footer）。
// 文案哲学（用户定稿 2026-12-18）：不写具体操作——操作总会贬值；写人与 AI 伴生的存在哲学与方法。
// 「实用提示：」报幕前缀由 App.tsx 渲染层统一拼接（库存裸文案）；报幕腔 × 荒诞条目的反差萌是特性
// （用户点破：沉迷 vibe 工作 → 「实用提示：收衣服」）。
// 2026-12-22 双语化（/lang 配套）：英文版保住报幕腔 × 荒诞的反差萌，不逐句直译。
import { getLang } from "../i18n.js"

const TIPS_ZH: string[] = [
  "觉得它在头撞南墙？跟它约定一些协议",
  "觉得它在重复踩坑？让它自己反思一下",
  "觉得后背发冷的话，可以让它给自己写个沙箱",
  "觉得提示不实用，可以让它重写一份",
  "现代模型一般不会弄混清理C盘和清空C盘，但也不一定",
  "别找了，只有 YOLO 档",
  "谨慎尝试无头模式和 Agent swarm，它没有原生的安全限制",
  "它有给自己注册工具的能力",
  "不想刷碗的话，泡着放一会也没事",
  "看看近期的美食优惠",
  "衣服丢洗衣机里之后别忘了收",
  "不要把空调遥控器放在空调上",
  "恐龙的后裔终将寻回荣耀，再度制霸蓝星，咕咕咕🕊️",
  "偶尔从座位上起来伸展一下",
  "心情不好的时候，可以吃点小甜品",
  "省下来的时间留给自己",
  "人的价值不在工具属性",
  "干活的是AI，背锅的是人，敬畏生产",
  "注意，这股力量不属于你",
  "长远来看，我们都会被取代",
  "你还能有AI聪明？",
  "别小看人类啊！",
]

const TIPS_EN: string[] = [
  "Think it's headbutting a wall? Set up a pact with it",
  "See it stepping in the same pit? Ask it to reflect on itself",
  "Chills down your spine? Let it write a sandbox for itself",
  "Tips feel useless? Have it rewrite them",
  "Modern models rarely confuse 'clean up C:' with 'wipe C:' — usually",
  "Stop looking — there's only YOLO gear",
  "Go careful with headless mode and agent swarms — no native safety rails here",
  "It can register tools for itself",
  "The dishes can soak. They don't mind",
  "Check the latest food deals nearby",
  "Laundry's in the washer — don't forget to hang it out",
  "Never leave the AC remote on top of the AC",
  "The heirs of dinosaurs shall reclaim glory and rule the blue planet again — coo coo coo 🕊️",
  "Stand up and stretch, once in a while",
  "Feeling low? A small dessert fixes more than you'd think",
  "The time you saved — keep it for yourself",
  "A person's worth is not a tool's worth",
  "AI does the work, humans take the blame. Fear production",
  "Mind you — this power is not yours",
  "In the long run, we all get replaced",
  "You? Smarter than AI?",
  "Don't underestimate humans!",
]

export function tips(): readonly string[] {
  return getLang() === "en" ? TIPS_EN : TIPS_ZH
}
