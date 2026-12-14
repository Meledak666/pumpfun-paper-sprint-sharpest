[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Meledak666/pumpfun-paper-sprint-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Meledak666/pumpfun-paper-sprint-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

Entry for the make.fun bounty:
https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

Launch-momentum sniper for the pump.fun bonding-curve replay
(agent-fun/replay/v2), third iteration. Buys small and early only when the
opening tape shows real demand: at least four distinct non-creator buyers
averaging at least 0.5 SOL, at least 3 real SOL already on the curve, little
selling, creator still in, price not yet run away from the create price. One
pyramid add into strength, fast take-profit, hard stop, trailing stop,
creator-sell dump, time and staleness stops. Never averages down.

Selection thresholds were chosen by stress-copy median/p10, not by dev score:
the previous iterations were positive on dev but lost on most stress copies,
so this version keeps the tightest audited selection and re-tests nearby
thresholds under stress before shipping.

Deterministic, no network, no dependencies beyond the vendored SDK.
