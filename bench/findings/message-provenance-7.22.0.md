# Nachrichtenherkunft in 7.22.0

Der Vergleich verwendet 7.21.23 (Commit `13df6021`) und den Releasekandidaten
7.22.0. Jede Probe beginnt mit einer leeren lokalen LanceDB. Deutsche und
englische Nachrichten beschreiben denselben synthetischen Sachverhalt.
Die Auswertung vergleicht die unter einer Karten-ID im Prompt sichtbare
Aussage mit dem Wortlaut ihrer Quelle.

| Probe | 7.21.23 | 7.22.0 |
| --- | ---: | ---: |
| Drei Nachrichten in einem Turn mit gemeinsamem Wortlaut, korrekte Zuordnung je Sprache | 1/3 | 3/3 |
| Zwei Blöcke derselben Nachricht bei gleichem Zeitstempel und umgekehrtem Suchrang, eigenständig korrekt zitierbare Blöcke je Sprache | 0/2 | 2/2 |
| Drei unabhängige gleichlautende Nachrichten, gespeicherte Zeilen bei vorgegebener Jev-Entscheidung ganz / geteilt / beides | 1 / 4 / 5 | 3 / 12 / 15 |

Die ersten zwei Zeilen prüfen die Kette von der Hostnachricht über Capture und
LanceDB bis zum registrierten Prompt-Hook. Das sind acht Durchläufe (zwei
Sprachfassungen, zwei Situationen, zwei Versionen). Alle drei Inhalte der
ersten Probe waren bereits in 7.21.23 sichtbar. In der zweiten Probe bleiben
die Blöcke in 7.22.0 einzeln zitierbar, wenn die tatsächliche Reihenfolge
aus den gespeicherten Angaben nicht hervorgeht. Für die dritte Zeile waren
die drei Jev-Speicherentscheidungen vorgegeben. Die 48 Erfassungen in zwölf
Datenbanken schließen Replay-Prüfungen mit stabilen Karten-IDs ein.

Die Regressionstests prüfen Herkunft und Wiederholung im Capture, die
zulässige Auflösung eines Teilstücks und die separate Behandlung von
Änderungen. [Capture](../../tests/group-speaker-context.test.js) ·
[Recall](../../tests/recall-source-message-id.test.js) ·
[Versionen](../../tests/source-message-revisions.test.js)

## GroupMemBench im Entwicklungsvergleich

Auf 715 öffentlichen Fragen mit drei Reader-Läufen und unabhängiger Bewertung
erzielte der breite Versuchsabruf 509/715 richtige Mehrheiten. Eine zusätzliche
Auswahl unter sieben archivierten Antworten kam auf 510/715. Sie korrigierte
die Mehrheit bei einer Finanzfrage. Diese Verfahren wurden mit dem
Entwicklungsaufbau auf Basis von 7.21.23 gemessen. Der breite Kontext verwendete
bis zu 138 Einträge und 80.000 UTF-16-Einheiten. Ein separat geprüfter
Belegselektor änderte bei keiner der 715 Fragen den Eingabetext.

Die Messung der Nachrichtenherkunft oben bewertet zitierfähige Originalquellen.
Eine neue GroupMemBench-Antwortquote für 7.22.0 steht aus.
