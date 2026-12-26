# PIT 数据核验报告

生成日期：2026-12-26。数据文件为 `app/src/main/assets/pitdata.js`，对应全部 40 条赛道。

## 结论

- **40/40 有起终点与维修区数据**。
- 起终点：29 条来自 `tobi/track-atlas` 的 `start_finish`，6 条来自 OSM `raceway=start-finish` 节点，1 条来自 `sf_extra`；其余 4 条无公开来源，保留 `circuits.js` 第一点并标为 low。
- 维修区：19 条直接使用 OpenTrackData 中心线；6 条补/拼接了 OpenTrackData 的入口/出口路段；5 条由 track-atlas 的 `pit_entry`/`pit_exit` 标记沿赛道中心线生成；6 条使用 OSM 几何；4 条仍为两点近似线，游戏端自动补缓坡接入。
- 地形/路面/维修区穿模：本机与 Codex 独立扫描均为 **40/40、0 残留**（详见 `TERRAIN_CLIPPING_REPORT.md` 与 `TERRAIN_CLIPPING_SCAN.json`）。

## 来源与许可

- OpenTrackData: chendo/opentrackdata（见每条 `source`），其几何来自 OpenStreetMap；数据 ODbL 1.0，© OpenStreetMap contributors。
- 起终点校正：tobi/track-atlas `start_finish`、OpenStreetMap `raceway=start-finish` 节点、`data-research/sf_extra.json`。
- 5 条由 atlas 标记生成的维修区为派生几何（medium），不是实测中心线；侧别由 atlas 标记与公开赛道资料交叉核对后选定：
  - Albert Park：左侧（[ausleisure](https://www.ausleisure.com.au/news/track-changes-at-new-look-albert-park-circuit)）。
  - Shanghai：右侧（[f1technical](https://www.f1technical.net/forum/viewtopic.php?p=162992)）。
  - Hungaroring：右侧（[FIA 2026 Hungarian GP notes](https://www.fia.com/system/files/decision-document/2026_hungarian_grand_prix_-_race_directors_competition_notes.pdf)）。
  - Jeddah：左侧（[RaceFans](https://www.racefans.net/2022/06/11/second-change-made-to-formula-1s-pit-lane-entry-rules-for-azerbaijan-gp/)）。
  - Las Vegas：左侧（[PlanetF1](https://www.planetf1.com/news/hardest-section-las-vegas-grand-prix-circuit)）。

## 起终点来源计数

- track-atlas: 29
- OSM 节点: 6
- sf_extra: 1
- 无公开来源（low）: 4

无公开起终点的 4 条：`ru-2014`（Sochi）、`pt-1972`（Estoril）、`br-1977`（Jacarepaguá）、`es-2026`（Madrid）。

## 维修区来源计数

- atlas-generated: 5
- OpenTrackData: 19
- OpenTrackData stitched: 6
- OSM way: 6
- derived 2-point: 4

## 逐条核验

| ID | 起终点来源 | SF 置信 | SF 到中心线 | pit 点数 | pit 来源 | pit 到赛道范围 | 首/尾到赛道 | 说明 |
|---|---|---|---:|---:|---|---:|---:|---|
| au-1953 | track-atlas melbourne | high | 3.9 | 179 | atlas-generated | 0.0–14.0 | 0.0/0.0 | atlas markers; generated left side |
| bh-2002 | track-atlas bahrain | high | 6.1 | 20 | OpenTrackData | 0.3–26.6 | 0.3/5.8 | — |
| cn-2004 | track-atlas shanghai | high | 5.4 | 141 | atlas-generated | 0.0–14.0 | 0.0/0.0 | atlas markers; generated right side |
| es-1991 | track-atlas barcelona | high | 3.3 | 36 | OpenTrackData stitched | 0.5–34.6 | 0.5/1.4 | entry/lane/exit stitched (OSM 33742214+178416729+178416733) |
| mc-1929 | track-atlas monaco | high | 0.3 | 31 | OpenTrackData | 0.1–59.2 | 0.5/0.1 | — |
| ca-1978 | track-atlas montreal | high | 0.6 | 40 | OSM way | 0.1–76.1 | 1.1/2.3 | OSM geometry; not independently verified |
| fr-1969 | track-atlas paul-ricard | high | 0.5 | 9 | OSM way | 3.4–8.3 | 6.2/6.9 | OSM geometry; not independently verified |
| at-1969 | track-atlas red-bull-ring | high | 4.4 | 32 | OpenTrackData | 0.6–83.2 | 3.7/0.6 | — |
| gb-1948 | track-atlas silverstone | high | 3.0 | 73 | OpenTrackData | 2.5–187.0 | 2.5/7.1 | — |
| de-1932 | OSM node 395005281 | high | 4.1 | 54 | OpenTrackData | 0.2–47.2 | 0.2/0.6 | — |
| hu-1986 | track-atlas hungaroring | high | 1.7 | 192 | atlas-generated | 0.0–14.0 | 0.0/0.0 | atlas markers; generated right side |
| be-1925 | track-atlas spa-francorchamps | high | 3.3 | 47 | OpenTrackData stitched | 1.4–56.0 | 1.4/1.4 | main F1 Pit Lane replaces Support Pit Lane (OSM 126807525) |
| it-1922 | track-atlas monza | high | 2.4 | 21 | OpenTrackData | 2.3–34.6 | 2.3/3.2 | — |
| sg-2008 | track-atlas singapore | high | 9.1 | 27 | OpenTrackData | 3.4–43.0 | 8.0/8.1 | — |
| ru-2014 | fallback | low | 0.0 | 2 | derived 2-point | 9.9–10.0 | 9.9/10.0 | data endpoints remain offset; game adds auto tapers |
| jp-1962 | track-atlas suzuka | high | 2.6 | 25 | OpenTrackData | 1.5–30.6 | 1.5/4.3 | — |
| us-2012 | track-atlas circuit-of-the-americas | high | 0.2 | 37 | OpenTrackData | 1.3–61.2 | 2.2/1.3 | — |
| mx-1962 | track-atlas mexico-city | high | 4.5 | 29 | OpenTrackData stitched | 0.7–34.3 | 3.7/0.7 | entry/lane/exit stitched (OSM 638504647+772763791) |
| br-1940 | track-atlas interlagos | high | 16.4 | 83 | OpenTrackData | 0.2–74.7 | 12.5/7.2 | — |
| ae-2009 | track-atlas yas-marina | high | 5.6 | 21 | OpenTrackData | 0.8–36.2 | 0.8/34.1 | game adds auto exit ramp |
| it-1953 | track-atlas imola | high | 1.0 | 34 | OpenTrackData | 0.8–32.6 | 4.5/3.6 | — |
| de-1927 | OSM node 3099078401 | high | 1.0 | 2 | derived 2-point | 10.0–10.1 | 10.0/10.1 | data endpoints remain offset; game adds auto tapers |
| pt-2008 | track-atlas portimao | high | 0.2 | 25 | OSM way | 0.3–116.4 | 2.2/0.3 | OSM geometry; not independently verified |
| it-1914 | track-atlas mugello | high | 1.9 | 26 | OpenTrackData | 0.2–52.2 | 8.9/6.3 | — |
| my-1999 | OSM node 1578189278 | high | 0.4 | 31 | OpenTrackData stitched | 1.6–126.8 | 10.0/1.6 | entry/lane/exit stitched (OSM 23410526+144359483) |
| tr-2005 | OSM node 1893855303 | high | 11.4 | 40 | OpenTrackData | 1.5–54.8 | 2.6/1.5 | — |
| nl-1948 | track-atlas zandvoort | high | 1.6 | 56 | OpenTrackData | 1.7–32.7 | 2.2/1.7 | — |
| fr-1960 | sf_extra | medium | 0.0 | 56 | OSM way | 0.3–61.9 | 0.7/0.3 | OSM geometry; not independently verified |
| pt-1972 | fallback | low | 0.0 | 54 | OpenTrackData | 1.5–66.9 | 6.7/1.5 | — |
| br-1977 | fallback | low | 0.0 | 2 | derived 2-point | 12.4–12.4 | 12.4/12.4 | data endpoints remain offset; game adds auto tapers |
| sa-2021 | track-atlas jeddah | high | 1.2 | 173 | atlas-generated | 0.0–14.0 | 0.0/0.1 | atlas markers; generated left side |
| us-2022 | track-atlas miami | high | 7.8 | 33 | OpenTrackData | 3.1–72.2 | 3.1/3.9 | — |
| qa-2004 | track-atlas losail | high | 14.8 | 53 | OpenTrackData stitched | 2.3–45.8 | 2.3/5.6 | entry/lane/exit stitched (OSM 1037707300+196193732) |
| es-2026 | fallback | low | 0.0 | 11 | OSM way | 1.5–78.3 | 1.5/9.2 | OSM geometry; not independently verified |
| az-2016 | track-atlas baku | high | 0.8 | 15 | OpenTrackData | 1.6–31.4 | 1.6/8.6 | — |
| us-2023 | track-atlas las-vegas | high | 1.3 | 157 | atlas-generated | 0.0–14.0 | 0.0/0.1 | atlas markers; generated left side |
| us-1909 | track-atlas indianapolis | high | 2.4 | 5 | OSM way | 24.3–64.7 | 64.7/24.3 | OSM geometry; game adds auto entry/exit ramps |
| ar-1952 | OSM node 9311100671 | high | 0.8 | 2 | derived 2-point | 10.8–10.8 | 10.8/10.8 | data endpoints remain offset; game adds auto tapers |
| za-1961 | OSM node 2331688961 | high | 2.4 | 12 | OpenTrackData | 2.3–42.1 | 2.3/5.8 | — |
| us-1956 | track-atlas watkins-glen | high | 1.6 | 29 | OpenTrackData stitched | 8.4–75.8 | 9.4/8.4 | entry/lane/exit stitched (OSM 50289311+20164027) |

说明：距离为游戏坐标单位（水平方向约为真实距离的 2 倍）。SF 到中心线距离是真实起终点坐标到游戏简化中心线的最近距离；较大值反映游戏折线简化误差，不代表起终点选错。pit 到赛道范围取中心线各点到中心线的最近距离；首/尾距离大于 0 表示数据首尾点在赛道上仍有一段偏移，其中两条 2 点近似线和 `ae-2009`/`us-1909` 由游戏端的自动缓坡接入。

## 仍存在的限制

- 4 条两点近似维修区线没有可用的真实入口/出口几何，依赖游戏端自动缓坡；其位置来自 OpenTrackData/赛道折线近似，置信度为 medium/low。
- 6 条 OSM 维修区几何（`ca-1978`、`fr-1969`、`pt-2008`、`fr-1960`、`es-2026`、`us-1909`）未逐条人工核实是否为当前 F1 主维修道；其中 `us-1909` 的端点离主道较远，目前依靠自动匝道。
- `Spa` 已由 OSM way 323851541（主 F1 Pit Lane，720.5m）替换原 OpenTrackData 选中的 Support Pit Lane（way 126807525，1203.3m）。
- `Sochi`、`Estoril`、`Jacarepaguá`、`Madrid` 的起终点仍是 low confidence 的兜底值。

## 验证

- 本机早期钩子扫描脚本 `/tmp/scan_terrain_early.js` 对 40 条赛道逐一检查道路、路肩/护栏外侧和 pit 带，结果为 0 个地形高点穿出路面的采样点；后续再生/拼接 5 条维修区后对受影响赛道复测仍为 0。
- Codex 的 `TERRAIN_CLIPPING_REPORT.md` / `TERRAIN_CLIPPING_SCAN.json` 采用实际 Three.js 网格按三角形取高，40/40 CLEAR。
