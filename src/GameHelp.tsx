import { t } from './i18n'
import './gameHelp.css'

export function GameHelp() {
  return (
    <details className="game-details game-guide">
      <summary>{t('怎样加入队友的游戏？')}</summary>
      <ol>
        <li>{t('双方使用相同版本的织界和游戏，进入同一房间，点「开始连接」。')}</li>
        <li>
          {t('一人在游戏里创建局域网房间，其他人打开局域网列表加入。《冰封王座》1.27 自动搜房仍在试验中。')}
        </li>
        <li>
          {t(
            '如果游戏要求输入地址，点开服队友的头像，复制「游戏地址」并粘贴到游戏里。端口以开服方游戏显示为准。',
          )}
          <p>
            {t('地址和端口填在同一栏的示例')} <code>10.20.30.2:54321</code>
          </p>
        </li>
      </ol>
      <p>
        {t(
          '连不上时，可点队友头像，选择「测试联机」。核对游戏版本和模组，保持防火墙开启，检查是否允许织界和游戏联网。',
        )}
      </p>
    </details>
  )
}
