# LanceDB-Wartung: prozessübergreifende Sperre

Ab 7.25.3 sichert eine beratende Sperrdatei je Tabelle ab, dass nie zwei Prozesse
gleichzeitig dieselbe Tabelle umschreiben. Sie gilt für die eingebaute
Kompaktierung (`runtime.lancedbCompaction`), `dailyConsolidation.lancedbOptimize`,
den Dashboard-Runner und `scripts/maintain-lancedb.mjs --apply`.

## Warum

Messung auf LanceDB 0.26 (Temp-Store, ein Prozess schreibt, aktualisiert und liest
laufend, zwei weitere rufen `table.optimize({ cleanupOlderThan })` in Schleife auf, 25 s):

| Lauf | Ergebnis |
|------|----------|
| ein Optimizer, Cutoff 1 h | nur `Retryable commit conflict` beim Optimizer (35 von 161); Schreiber und Leser fehlerfrei |
| ein Optimizer, Cutoff = jetzt | Optimizer weiter nur Commit-Konflikte, aber beim Schreiber `Not found: ...data/<id>.lance`, `Panic in async function` und ein nativer Absturz im Konfliktlöser (`DatasetNotFound ... _versions/N.manifest`) |
| zwei Optimizer, Cutoff = jetzt | zusätzlich beim Optimizer `Object at location ... not found` (`_versions`, `_transactions`, `data`), `dataset does not contain a fragment a rewrite operation wants to rewrite`; beim Schreiber fehlgeschlagene `add`/`update`; einmal eine doppelte Zeilen-ID |
| zwei Optimizer, Cutoff 1 h | nur Commit-Konflikte, keine Daten- oder Leserfehler |

Zeilen, deren Schreibvorgang ohne Fehler zurückkam, gingen in keinem Lauf verloren. Der Schaden sind
fehlgeschlagene Schreib- und Lesezugriffe, ein Absturz und selten ein Duplikat, sobald zwei Optimizer
mit Aufräumen gleichzeitig laufen. Der eingebaute Kompaktierer räumt nur Versionen älter als
`keepVersionsHours` (24 h) auf; die Gefahr entsteht vor allem durch fremde Skripte mit kurzem Cutoff.

## Protokoll für eigene Skripte

Sperrdatei: `<LanceDB-Basispfad>/_optimize/.locks/<agentId>.lock` (Verzeichnis `0700`).
Der Basispfad ist das Verzeichnis, das je Agent ein Unterverzeichnis mit `memories.lance` enthält
(Standard `~/.openclaw/memory/lancedb-namespaced`).

1. Datei exklusiv anlegen (`open(path, "wx")`). Inhalt: JSON mit `nonce`, `pid`, `host`, `acquiredAt` (ISO).
2. Existiert sie und ist nicht veraltet: **nicht optimieren**, später erneut versuchen.
3. Veraltet ist sie, wenn die Änderungszeit älter als 120 s ist und der Halter tot ist (`kill -0 pid` auf
   demselben Host), oder wenn sie älter als 20 min ist (deckt wiederverwendete pids und fremde Hosts ab).
   Dann beiseitelegen, erneut prüfen, neu anlegen.
4. Während eines langen Laufs alle 30 s die Änderungszeit der Datei erneuern (`touch`), solange sie noch die eigene `nonce` trägt.
5. Nach dem Lauf nur löschen, wenn sie noch die eigene `nonce` trägt.

In Node.js gibt es den Helfer fertig:

```js
import { tryAcquireOptimizeLock } from "<plugin>/lib/optimize-file-lock.js";
const lock = tryAcquireOptimizeLock(basePath, "main");
if (!lock.acquired) process.exit(0);   // lock.holder nennt pid/host/Zeit
try { await table.optimize({ cleanupOlderThan }); } finally { lock.release(); }
```

Die Sperre blockiert weder Schreiben noch Lesen, nur andere Optimizer. Sie ist beratend:
ein Skript, das sie ignoriert, wird nicht aufgehalten. Wer auf Nummer sicher gehen will,
lässt eigene Optimize-Cronjobs ganz weg, denn die eingebaute Kompaktierung läuft ohnehin.

## Verhalten im Plugin

- Kompaktierer: überspringt bei fremdem Halter (`reason: "foreign-lock"`), eine Warnung je Serie, weitere Überspringen auf `debug`.
- `dailyConsolidation` und Dashboard warten bis zu ihrem Zeitlimit, danach `busy` mit Warnung.
- Die Sperre wird erst freigegeben, wenn das native `optimize()` wirklich beendet ist, auch nach einem Zeitlimit.
- Ein Store, der auf der Platte nicht existiert, bekommt keine Sperrdatei. Ist die Sperrdatei nicht nutzbar (Dateisystemfehler), läuft der Optimize wie bisher (nur Prozess-Sperre).
- `scripts/maintain-lancedb.mjs --apply` überspringt eine gesperrte Tabelle mit Hinweis; `--dry-run` nimmt keine Sperre.
- Ausschalten: `runtime.lancedbCompaction.crossProcessLock: false`.
