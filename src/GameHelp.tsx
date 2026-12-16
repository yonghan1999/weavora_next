import { t } from './i18n'
import './gameHelp.css'

export function GameHelp() {
  return (
    <details className="game-details game-guide">
      <summary>{t('怎样加入队友的游戏？')}</summary>
      <ol>
        <li>{t('只和信任的队友联机。双方用同一版本的织界和游戏，进入同一房间并开启「游戏联机」。')}</li>
        <li>{t('点开服队友的头像，选择「测试联机」。收到回复后，点「游戏地址」旁的数字复制。')}</li>
        <li>
          {t('在游戏里选「直接连接」，粘贴地址。需要端口时，填写开服队友在游戏里看到的端口。')}
          <p>
            {t('地址和端口填在同一栏的示例')} <code>10.20.30.2:54321</code>
          </p>
        </li>
      </ol>
      <p>{t('连不上时，先核对地址、端口和游戏模组。保持防火墙开启，检查是否允许织界和游戏联网。')}</p>
    </details>
  )
}
