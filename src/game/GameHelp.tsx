import { t } from '../i18n'
import './gameHelp.css'

export function GameHelp() {
  return (
    <>
      <GameTroubleshooting />
      <details className="game-details game-guide">
        <summary>{t('怎样加入队友的游戏？')}</summary>
        <ol>
          <li>{t('双方使用相同版本的织界和游戏，进入同一房间并开启联机。')}</li>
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
    </>
  )
}

export function GameTroubleshooting() {
  return (
    <details className="game-details game-trouble">
      <summary>{t('找不到游戏房间？')}</summary>
      <ol>
        <li>{t('先看开服队友的联机状态。即使能通话，双方也要各自开启联机，再测一次和这位队友的连接。')}</li>
        <li>{t('测试只检查往返。请开服的队友留在游戏房间里等候，其他人退出局域网列表再打开。')}</li>
        <li>
          {t('《冰封王座》1.27 要核对完整补丁号和地图，使用默认局域网设置。换人建房时，请测试新开服的队友。')}
        </li>
        <li>
          {t('切换网络或开关加速器后，等织界恢复再测。仍无结果时，双方重新开启联机，再重启游戏试一次。')}
        </li>
        <li>
          {t('保持防火墙开启，检查是否允许织界和游戏联网。支持直接连接的游戏还可试用开服队友的游戏地址。')}
        </li>
      </ol>
    </details>
  )
}
