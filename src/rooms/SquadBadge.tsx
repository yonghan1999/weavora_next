import {
  Swords,
  Trees,
  Moon,
  Orbit,
  Gamepad2,
  Headphones,
  Crown,
  Flame,
  Shield,
  Trophy,
  Rocket,
  Ghost,
  Sword,
  Axe,
  Pickaxe,
  Castle,
  ChessKnight,
  Dice5,
  Dices,
  Target,
  Crosshair,
  Joystick,
  Puzzle,
  Medal,
  Cat,
  Dog,
  Rabbit,
  Bird,
  Fish,
  Turtle,
  Snail,
  Bug,
  Rat,
  PawPrint,
  Birdhouse,
  Origami,
  Sun,
  Snowflake,
  Mountain,
  Waves,
  CloudLightning,
  Leaf,
  Sprout,
  Flower2,
  TreePine,
  Rainbow,
  CloudMoon,
  Eclipse,
  Coffee,
  Pizza,
  Cake,
  IceCreamCone,
  Cherry,
  Apple,
  Croissant,
  CupSoda,
  Bike,
  Tent,
  Music,
  Camera,
  WandSparkles,
  Sparkles,
  Gem,
  Star,
  Skull,
  Wand,
  HatGlasses,
  Telescope,
  Satellite,
  Zap,
  Heart,
  Compass,
  ImagePlus,
} from 'lucide-react'
import { useState, useRef } from 'react'
import { t, locale } from '../i18n'
const icons = [
  Swords,
  Trees,
  Moon,
  Orbit,
  Gamepad2,
  Headphones,
  Crown,
  Flame,
  Shield,
  Trophy,
  Rocket,
  Ghost,
  Sword,
  Axe,
  Pickaxe,
  Castle,
  ChessKnight,
  Dice5,
  Dices,
  Target,
  Crosshair,
  Joystick,
  Puzzle,
  Medal,
  Cat,
  Dog,
  Rabbit,
  Bird,
  Fish,
  Turtle,
  Snail,
  Bug,
  Rat,
  PawPrint,
  Birdhouse,
  Origami,
  Sun,
  Snowflake,
  Mountain,
  Waves,
  CloudLightning,
  Leaf,
  Sprout,
  Flower2,
  TreePine,
  Rainbow,
  CloudMoon,
  Eclipse,
  Coffee,
  Pizza,
  Cake,
  IceCreamCone,
  Cherry,
  Apple,
  Croissant,
  CupSoda,
  Bike,
  Tent,
  Music,
  Camera,
  WandSparkles,
  Sparkles,
  Gem,
  Star,
  Skull,
  Wand,
  HatGlasses,
  Telescope,
  Satellite,
  Zap,
  Heart,
  Compass,
]
const names = [
  '双剑',
  '森林',
  '月亮',
  '星球',
  '手柄',
  '耳机',
  '王冠',
  '火焰',
  '盾牌',
  '奖杯',
  '火箭',
  '幽灵',
  '宝剑',
  '战斧',
  '矿镐',
  '城堡',
  '骑士',
  '骰子',
  '双骰',
  '靶心',
  '准星',
  '摇杆',
  '拼图',
  '奖牌',
  '猫咪',
  '小狗',
  '兔子',
  '飞鸟',
  '小鱼',
  '乌龟',
  '蜗牛',
  '甲虫',
  '小鼠',
  '脚印',
  '鸟屋',
  '纸鹤',
  '太阳',
  '雪花',
  '山峰',
  '海浪',
  '雷云',
  '叶子',
  '新芽',
  '花朵',
  '松树',
  '彩虹',
  '月夜',
  '日食',
  '咖啡',
  '披萨',
  '蛋糕',
  '冰淇淋',
  '樱桃',
  '苹果',
  '羊角包',
  '饮料',
  '自行车',
  '帐篷',
  '音乐',
  '相机',
  '魔法棒',
  '星光',
  '宝石',
  '星星',
  '骷髅',
  '法杖',
  '侦探',
  '望远镜',
  '卫星',
  '闪电',
  '爱心',
  '罗盘',
]
const english = [
  'Swords',
  'Trees',
  'Moon',
  'Orbit',
  'Gamepad2',
  'Headphones',
  'Crown',
  'Flame',
  'Shield',
  'Trophy',
  'Rocket',
  'Ghost',
  'Sword',
  'Axe',
  'Pickaxe',
  'Castle',
  'ChessKnight',
  'Dice5',
  'Dices',
  'Target',
  'Crosshair',
  'Joystick',
  'Puzzle',
  'Medal',
  'Cat',
  'Dog',
  'Rabbit',
  'Bird',
  'Fish',
  'Turtle',
  'Snail',
  'Bug',
  'Rat',
  'PawPrint',
  'Birdhouse',
  'Origami',
  'Sun',
  'Snowflake',
  'Mountain',
  'Waves',
  'CloudLightning',
  'Leaf',
  'Sprout',
  'Flower2',
  'TreePine',
  'Rainbow',
  'CloudMoon',
  'Eclipse',
  'Coffee',
  'Pizza',
  'Cake',
  'IceCreamCone',
  'Cherry',
  'Apple',
  'Croissant',
  'CupSoda',
  'Bike',
  'Tent',
  'Music',
  'Camera',
  'WandSparkles',
  'Sparkles',
  'Gem',
  'Star',
  'Skull',
  'Wand',
  'HatGlasses',
  'Telescope',
  'Satellite',
  'Zap',
  'Heart',
  'Compass',
]

const colors = ['#6054c9', '#097e75', '#2364ad', '#ad4776', '#a45521', '#485570']
export function SquadBadge({ value = '0:0' }: { value?: string }) {
  const [i, c] = value.split(':').map(Number)
  const Icon = icons[i] ?? icons[0]
  return value.startsWith('data:image/webp;base64,') ? (
    <img className="sqBadge" alt="" src={value} />
  ) : (
    <span className="sqBadge" style={{ background: colors[c] }}>
      <Icon size={22} />
    </span>
  )
}
export function BadgePicker({
  value,
  change,
  uploading,
}: {
  uploading: (busy: boolean) => void
  value: string
  change: (v: string) => void
}) {
  const [i, c] = value.split(':').map(Number)
  const [group, set] = useState(Math.floor((i || 0) / 12))
  const [expanded, expand] = useState(false)
  const [error, warn] = useState(false)
  const [busy, wait] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  async function upload(image: File) {
    warn(false)
    wait(true)
    uploading(true)
    try {
      if (image.size > 5242880 || !['image/png', 'image/jpeg', 'image/webp'].includes(image.type))
        throw Error()
      const bitmap = await createImageBitmap(image)
      try {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 96
        const w = Math.min(bitmap.width, bitmap.height)
        canvas
          .getContext('2d')!
          .drawImage(bitmap, (bitmap.width - w) / 2, (bitmap.height - w) / 2, w, w, 0, 0, 96, 96)
        const data = canvas.toDataURL('image/webp', 0.78)
        if (!data.startsWith('data:image/webp;base64,') || data.length > 20023) throw Error()
        change(data)
      } finally {
        bitmap.close()
      }
    } catch {
      warn(true)
    } finally {
      wait(false)
      uploading(false)
    }
  }
  return (
    <div className="sqPick">
      <div className="row">
        <SquadBadge value={value} />
        <button
          type="button"
          disabled={busy}
          className="btn"
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          {t('选择小队图标')}
        </button>
        <button type="button" disabled={busy} className="btn" onClick={() => file.current?.click()}>
          <ImagePlus />
          {t('上传图片')}
        </button>
        <input
          ref={file}
          hidden
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={(e) => {
            const img = e.target.files?.[0]
            e.target.value = ''
            if (img) void upload(img)
          }}
        />
      </div>
      {error && <small role="alert">{t('请选择 5 MiB 以内的 PNG、JPG 或 WebP 图片。')}</small>}
      {expanded && (
        <fieldset disabled={busy}>
          <div className="row">
            {[t('热门'), t('竞技'), t('动物'), t('自然'), t('生活'), t('奇幻')].map((name, n) => (
              <button type="button" key={n} aria-pressed={group === n} onClick={() => set(n)}>
                {name}
              </button>
            ))}
          </div>
          <div className="sqIcons">
            {icons.slice(group * 12, group * 12 + 12).map((Icon, n) => {
              const index = n + 12 * group
              return (
                <button
                  type="button"
                  key={index}
                  title={
                    locale() === 'en' ? english[index].replace(/([a-z])([A-Z])/g, '$1 $2') : names[index]
                  }
                  aria-pressed={i === index}
                  onClick={() => change(index + ':' + (c || 0))}
                >
                  <Icon size={21} />
                </button>
              )
            })}
          </div>
          <div className="row">
            {colors.map((color, n) => (
              <button
                type="button"
                aria-label={t('颜色 {n}', { n: n + 1 })}
                key={color}
                aria-pressed={c === n}
                style={{ background: color, width: 26, height: 26, borderRadius: '50%' }}
                onClick={() => change((Number.isInteger(i) ? i : group * 12) + ':' + n)}
              />
            ))}
          </div>
        </fieldset>
      )}
    </div>
  )
}
