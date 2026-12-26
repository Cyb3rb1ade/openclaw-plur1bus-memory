/** N65-H, N66-H: a time is set only for a request with its duration and topic. In front any statement may stand, behind only a reason. Without a request a duration is a plan in doubt. */
import assert from "node:assert/strict";
import test from "node:test";

import { createReminderDecider } from "../lib/reminder-decider.js";
import { offeredReminderText, planReminderExtraction } from "../lib/reminder-extraction.js";
import { findRelativeReminder } from "../lib/reminder-relative.js";

const now = Date.parse("2026-12-23T20:00:00+01:00");
const timeZone = "Europe/Berlin";
const plan = (text) => planReminderExtraction({ role: "user", text }, { now, timeZone });
const lines = (text) => text.trim().split("\n");

const EVERYDAY = lines(`
Erinnere mich in 10 Minuten an den Kuchen
Erinnere mich in 20 Minuten an die Wäsche, danke
Erinnere mich in 20 Minuten an die Wäsche, bitte
Bernd, erinnere mich in 10 Minuten an den Müll
Hallo Bernd, erinnere mich bitte in 2 Stunden an den Anruf bei Mama
Hey Bernd erinnere mich in 10 Minuten an den Tee
Hi, erinnere mich in einer Stunde an die Tabletten
Guten Morgen, erinnere mich in 3 Stunden an den Zahnarzt
Lieber Bernd, erinnere mich bitte in 10 Minuten an die Pizza
Ach ja, erinnere mich in 10 Minuten an den Herd
Übrigens, erinnere mich in 2 Tagen an Omas Geburtstag
Oh, und erinnere mich in 10 Minuten ans Fenster
Ok super, dann erinnere mich in 30 Minuten an die Nudeln
Dann erinnere mich in 5 Minuten bitte an den Tee
Ja bitte erinnere mich in 5 Minuten daran, den Ofen auszumachen
Kannst du mich in 10 Minuten an den Kuchen erinnern?
Kannst du mich bitte in einer Stunde daran erinnern, Tom anzurufen?
Könntest du mich in 2 Stunden an die Wäsche erinnern, danke dir
Würdest du mich in 10 Minuten an die Eier erinnern?
Erinnere mich in 10 Minuten, den Müll rauszubringen
Erinnere mich in 10 Minuten daran, den Müll rauszubringen
Erinnere mich in 2 Stunden daran, dass ich Tom anrufen muss
Erinnere mich in 10 Minuten daran, dass der Kuchen raus muss, danke
Erinnere mich in 2 Stunden an Milch, Brot und Käse
Erinnere mich in 2 Stunden an Milch und Brot
Erinnere mich in 2 Stunden an die Wäsche und den Müll
Erinnere mich in 2 Stunden an das Essen mit Tom
Erinnere mich in 10 Minuten an die Wäsche im Keller
Erinnere mich in 10 Minuten an den Müll, wenn du magst
Wenn du Zeit hast, erinnere mich in 10 Minuten an den Müll
Wenn's geht, erinnere mich in 2 Stunden an Tom
In 10 Minuten bitte an die Eier erinnern
In einer Stunde erinnere mich bitte an den Bericht
In 2 Stunden, erinnere mich an die Wäsche
Sag mir in 20 Minuten Bescheid, dass die Pizza fertig ist
Sag mir bitte in einer halben Stunde, dass ich los muss
Gib mir in 10 Minuten Bescheid wegen der Nudeln
Weck mich in 20 Minuten
Weck mich in 30 Minuten, danke!
Schreib mir in 2 Stunden, dass ich trinken soll
Ich brauche in 2 Stunden eine Erinnerung an den Anruf
Stell mir einen Wecker in 20 Minuten
Mach mir bitte in 10 Minuten eine Erinnerung für die Pizza
Ich möchte in 2 Stunden an die Tabletten erinnert werden
Sei so lieb und erinnere mich in 10 Minuten an den Tee
Wäre super, wenn du mich in 10 Minuten an den Tee erinnerst
Ich möchte, dass du mich in 10 Minuten an den Tee erinnerst
erinnere mich in 10 minuten an die wäsche
erinnere mich in 10 minuten an milch und brot, danke
Remind me in 10 minutes to check the oven
Remind me in 10 minutes to check the oven, please
Remind me in 20 minutes to take the laundry out, thanks
Please remind me in 2 hours to call mom
Hey, remind me in 5 minutes to turn off the stove
Bernd, remind me in 10 minutes to call Tom
Hi Bernd, can you remind me in 10 minutes to call Tom?
Can you remind me in 2 hours to take my pills?
Could you please remind me in 30 minutes to move the car?
Would you remind me in 3 days to pay the rent, please?
In 10 minutes, remind me to call Tom
In an hour remind me to stretch
Remind me in 2 days about the invoice
Remind me in 10 minutes to buy milk, eggs and bread
Remind me in 10 minutes to buy milk, eggs, and bread
Remind me in 10 minutes to call Tom because he is waiting
Remind me in 10 minutes to call Tom and ask him about the car
Remind me in 2 hours to call the guy who fixes the sink
If possible, remind me in 10 minutes to call Tom
Remind me in 10 minutes to call Tom, if you can
Wake me up in 20 minutes
Wake me in 20 minutes, please
Let me know in 10 minutes that the pizza is done
Tell me in 10 minutes to leave
Ping me in 2 hours about the offer, thanks
I need you to remind me in 10 minutes to call Tom
I want you to remind me in 2 hours to drink water
Oh and remind me in 10 minutes to close the window
Set an alarm in 20 minutes
Set a reminder in 2 hours to call Tom
I'd like a reminder in 2 hours to call Tom
Make sure to remind me in 10 minutes to call Tom
Ich habe Pizza im Ofen, erinnere mich in 12 Minuten daran
Ich gehe kurz duschen, erinnere mich in 20 Minuten an die Suppe
Ich gehe jetzt einkaufen, erinnere mich in 10 Minuten an Milch
Ich backe gerade, erinnere mich bitte in 40 Minuten an das Brot
Der Kuchen ist im Ofen, erinnere mich in 30 Minuten daran
Die Waschmaschine läuft, erinnere mich in 90 Minuten an die Wäsche
Kuchen ist im Ofen, weck mich in 30 Minuten
Das Nudelwasser kocht, sag mir in 10 Minuten Bescheid
Wir kochen Eier, sag mir in 7 Minuten Bescheid
Bin kurz weg, erinnere mich in 15 Minuten an den Herd
Müll rausbringen, erinnere mich in 10 Minuten
Erinnere mich in 10 Minuten an den Kuchen, weil er sonst verbrennt
Erinnere mich in 10 Minuten an den Müll, sonst vergesse ich es
Erinnere mich in 10 Minuten: Herd ausmachen
der kuchen ist im ofen, erinnere mich in 20 minuten
I'm baking a cake, remind me in 40 minutes to check it
I'm going out, please remind me in 2 hours to feed the cat
The cake is in the oven, remind me in 30 minutes
The laundry is running, so remind me in 90 minutes to hang it up
Cake is in the oven, remind me in 20 minutes
It's really important, remind me in 2 hours to call the bank
`);

/** Just as ordinary, but with more than a reason behind the request, a heading, or a limit in the topic: the model settles the time, without one the user is asked. */
const EXPLAINED = lines(`
Erinnere mich in 10 Minuten an den Müll, ich vergesse das sonst
Erinnere mich in einer Stunde an die Tabletten, das ist wichtig
Erinnere mich in einer Stunde an die Tabletten, ist wichtig!
Erinnere mich in 3 Tagen an die Mail, die Eva geschickt hat
Erinnere mich in 3 Tagen an das Buch, das ich bestellt habe
Weck mich bitte in einer Stunde, ich muss noch arbeiten
Mir fällt ein: erinnere mich in 10 Minuten an die Blumen
Kuchen: erinnere mich in 10 Minuten daran
Erinnere mich in 10 Minuten an den Kuchen - der verbrennt sonst
Remind me in 10 minutes to call Tom, it's important
Remind me in 10 minutes to call Tom, I keep forgetting
Remind me in 10 minutes to ask Tom if he is coming
`);

/** Conditions and other starting points, repetitions, second thoughts. */
const OPEN = lines(`
Sollte es regnen, erinnere mich in 20 Minuten an die Wäsche
Hey sollte es regnen, erinnere mich in 10 Minuten an die Wäsche
Sollte Tom kommen, erinnere mich in 10 Minuten an den Kuchen
Sollten Gäste kommen, kannst du mich in 10 Minuten an den Kuchen erinnern?
Sollte es regnen, kannst du mich in 10 Minuten an die Wäsche erinnern?
Bei Regen erinnere mich in 20 Minuten an die Wäsche
Bei Regen: erinnere mich in 20 Minuten an die Wäsche
Bei Ankunft erinnere mich in 10 Minuten an den Anruf
Beim Losfahren erinnere mich in 10 Minuten an Tom
Zum Filmstart erinnere mich in 30 Minuten an die Pizza
Mit dem Gong erinnere mich in 10 Minuten ans Essen
Im Anschluss an das Meeting erinnere mich in 10 Minuten an Tom
Anschließend erinnere mich in 10 Minuten an den Müll
Anschließend, erinnere mich in 10 Minuten an den Müll
Hinterher erinnere mich in 10 Minuten an den Müll
Hinterher, erinnere mich in 10 Minuten an den Müll
Im Fall, dass es regnet, erinnere mich in 10 Minuten an die Wäsche
Für den Fall, dass es regnet, erinnere mich in 10 Minuten an die Wäsche
Sowie Tom da ist, erinnere mich in 10 Minuten an den Müll
Angenommen, es regnet, erinnere mich in 10 Minuten an die Wäsche
Vorausgesetzt, Tom ist da, erinnere mich in 10 Minuten an den Müll
Zuhause erinnere mich in 10 Minuten an den Müll
Ich koche, dann erinnere mich in 10 Minuten an Tom
Der Film fängt an und dann erinnere mich in 10 Minuten an die Pizza
Wenn es regnet, wäre es super, wenn du mich in 10 Minuten an die Wäsche erinnerst
Sollte es regnen, wäre es nett, wenn du mich in 10 Minuten an die Wäsche erinnerst
Wenn Tom kommt und du Zeit hast, erinnere mich in 10 Minuten an den Müll
Should it rain, remind me in 20 minutes to close the window
Should Tom call, please remind me in 20 minutes to call back
In case Tom calls, remind me in 10 minutes to call back
In case of rain, remind me in 10 minutes to close the window
As long as Tom is away, remind me in 10 minutes to call
Upon arrival remind me in 10 minutes to call Tom
On arrival remind me in 10 minutes to call Tom
Assuming it rains, remind me in 10 minutes to close the window
Provided Tom is home, remind me in 10 minutes to call
Provided that Tom is home, remind me in 10 minutes to call
With the bell remind me in 10 minutes to go
Erinnere mich in 10 Minuten an die Wäsche im Fall von Regen
Erinnere mich in 10 Minuten an die Wäsche, bei Regen
Erinnere mich in 30 Minuten an die Pizza ab dem Klingeln
Erinnere mich in 30 Minuten an die Pizza, gezählt ab Filmstart
Erinnere mich in 30 Minuten an die Pizza, gerechnet ab dem Klingeln
Erinnere mich in 30 Minuten an den Müll, solange Tom weg ist
Erinnere mich in 30 Minuten an den Müll solange Tom weg ist
Erinnere mich in 30 Minuten an die Wäsche, sollte es regnen
Erinnere mich in 30 Minuten an die Wäsche sollte es regnen
Erinnere mich in 30 Minuten an die Wäsche, vorausgesetzt es regnet
Erinnere mich in 30 Minuten an die Wäsche, angenommen es regnet
Erinnere mich in 10 Minuten an die Wäsche, im Fall dass es regnet
Kannst du mich in 10 Minuten an die Wäsche erinnern, sollte es regnen?
Kannst du mich in 10 Minuten an die Wäsche erinnern bei Regen?
Remind me in 10 minutes to call Tom once Tom is home
Remind me in 10 minutes to call Tom, once he is home
Remind me in 10 minutes to close the window should it rain
Remind me in 10 minutes to close the window, should it rain
Remind me in 10 minutes to close the window in case it rains
Remind me in 10 minutes to close the window in case of rain
Remind me in 10 minutes to call as long as Tom is away
Remind me in 10 minutes to close the window if it rains
Remind me in 10 minutes to call Tom provided he is home
Remind me in 10 minutes to call Tom, starting when he leaves
Erinnere mich in 10 Minuten an den Müll, ich mach es selbst
Erinnere mich in 10 Minuten an den Müll, warte, der ist schon draußen
Erinnere mich in 10 Minuten an den Müll, der ist schon draußen
Erinnere mich in 10 Minuten an den Müll, ach was, ich mach's direkt
Erinnere mich in 10 Minuten an den Müll - ach, Tom macht das
Erinnere mich in 10 Minuten an den Müll … egal
Erinnere mich in 10 Minuten an den Müll... egal
Erinnere mich in 10 Minuten an Tom, obwohl, ich ruf ihn direkt an
Erinnere mich in 10 Minuten an den Müll, Tom bringt den Müll raus
Erinnere mich in 10 Minuten an den Müll, danke, hat sich geklärt
Erinnere mich in 10 Minuten an den Müll, das muss Tom machen
Erinnere mich in 10 Minuten, das mach ich selbst
Erinnere mich in 10 Minuten an den Müll, zweimal bitte
Erinnere mich in 10 Minuten an den Müll, bitte zweimal
Erinnere mich in 10 Minuten an den Müll und wiederhole das ständig
Erinnere mich in 10 Minuten an den Müll und sag Tom Bescheid
Erinnere mich in 10 Minuten an den Müll und zwar ständig
Erinnere mich in 10 Minuten zweimal an den Müll
Erinnere mich in 10 Minuten an den Müll, dann nochmal
Kannst du mich in 10 Minuten an den Müll erinnern, ach nein, ich mach's
In 10 Minuten erinnere mich an den Müll, ich mach es selbst
Remind me in 10 minutes to call Tom, oh wait, he's here
Remind me in 10 minutes to call Tom, actually I'll do it now
Remind me in 10 minutes to call Tom - scratch that
Remind me in 10 minutes to call Tom, he's already here
Remind me in 10 minutes to call Tom, I'll do it
Remind me in 10 minutes to call Tom and keep nagging
Remind me in 10 minutes to call Tom, twice
Remind me in 10 minutes to call Tom twice a day
Remind me in 10 minutes to call Tom, Eva will do it
Im Büro erinnere mich in 10 Minuten an Tom
Unterwegs erinnere mich in 10 Minuten an Tom
Beim nächsten Klingeln erinnere mich in 10 Minuten an Tom
Ich gehe duschen, anschließend erinnere mich in 10 Minuten an Tom
Eventuell erinnere mich in 10 Minuten an Tom, je nachdem
Erinnere mich in 10 Minuten eventuell an Tom
Erinnere mich in 10 Minuten an Tom, je nach Wetter
Erinnere mich in 10 Minuten an Tom, falls nötig
Erinnere mich in 10 Minuten an Tom, wenn nötig
Erinnere mich in 10 Minuten an Tom, aber nur bei Regen
Erinnere mich in 10 Minuten an Tom, aber leise
Erinnere mich in 10 Minuten an Tom, gerechnet vom Klingeln
Erinnere mich in 10 Minuten an Tom, sprich um neun
Erinnere mich in 10 Minuten an Tom, also gleich
Erinnere mich in 10 Minuten an den Müll, hab ihn rausgebracht
Erinnere mich in 10 Minuten an den Müll, ist weg
Erinnere mich in 10 Minuten an den Müll, geht klar
Erinnere mich in 10 Minuten an den Müll, passt
Erinnere mich in 10 Minuten an den Müll, fertig
Erinnere mich in 10 Minuten an den Müll, Abbruch
Erinnere mich in 10 Minuten an den Müll, hör auf
Erinnere mich in 10 Minuten an den Müll, Eva hat ihn geholt
Erinnere mich in 10 Minuten an den Müll, den hat Eva geholt
Erinnere mich in 10 Minuten an den Müll, die Eva hat ihn geholt
Erinnere mich in 10 Minuten an den Müll, wir haben das
Erinnere mich in 10 Minuten an den Müll, und in 20 an Tom
Erinnere mich in 10 Minuten an den Müll und dann nochmal
Erinnere mich in 10 Minuten an den Müll und bleib dran
Erinnere mich in 10 Minuten an den Müll, bis ich es mache
Kannst du mich in 10 Minuten an den Müll erinnern, Eva macht das
Kannst du mich in 10 Minuten erinnern, das mach ich selbst
Kannst du mich in 10 Minuten an den Müll erinnern und wiederhole das?
Bei Regen kannst du mich in 10 Minuten an die Wäsche erinnern
Remind me in 10 minutes to call Eva, or not
Remind me in 10 minutes to call Eva, forget it
Remind me in 10 minutes to call Eva, she called me
Remind me in 10 minutes to call Eva, done
Remind me in 10 minutes to call Eva, wait
Remind me in 10 minutes to call Eva, Tom did it
Remind me in 10 minutes to call Eva, only if it rains
Remind me in 10 minutes to call Eva, counting from landing
Remind me in 10 minutes to call Eva, depending on the weather
Remind me in 10 minutes to call Eva unless she calls
Remind me in 10 minutes to call Eva, several times
At the bell remind me in 10 minutes to call Eva
If it rains, can you remind me in 10 minutes to close the window?
Supposing Tom calls, remind me in 10 minutes to call Eva
After landing, remind me in 10 minutes to call Eva
Given that it rains, remind me in 10 minutes to call
The moment Tom calls, remind me in 10 minutes to call back
The moment the bell is rung, remind me in 10 minutes to go
The instant it rains, remind me in 10 minutes to close the window
In the event of rain, remind me in 10 minutes to close the window
Depending on the weather, remind me in 10 minutes to call Eva
Es sei denn, Tom kommt, erinnere mich in 10 Minuten an den Müll
Should the bus be late, remind me in 10 minutes to call Tom
Erinnere mich in 10 Minuten an den Müll es sei denn Tom bringt ihn raus
Erinnere mich in 10 Minuten daran, dass ich gehe es sei denn Tom kommt
Erinnere mich in 10 Minuten an den Müll so lange Tom weg ist
Erinnere mich in 10 Minuten an den Müll soweit Tom weg ist
Erinnere mich in 10 Minuten an den Müll insofern Tom weg ist
Erinnere mich in 10 Minuten an den Müll unter der Bedingung dass Tom weg ist
Erinnere mich in 10 Minuten an den Müll ausgenommen Tom ist da
Erinnere mich in 10 Minuten an den Müll bloß bei Regen
Erinnere mich in 10 Minuten an den Müll im Falle von Regen
Erinnere mich in 10 Minuten an den Müll fünfmal
Erinnere mich in 10 Minuten an den Müll ein paar Mal
Erinnere mich in 10 Minuten an den Müll mehrfach
Erinnere mich in 10 Minuten an den Müll andauernd
Erinnere mich in 10 Minuten an den Müll ach egal
Erinnere mich in 10 Minuten an den Müll quatsch an die Wäsche
Erinnere mich in 10 Minuten an den Müll danke geht schon
Erinnere mich in 10 Minuten an den Müll, danke geht schon
Erinnere mich in 10 Minuten an den Müll, danke hat geklappt
Erinnere mich in 10 Minuten an den Müll, danke passt
Erinnere mich in 10 Minuten an den Müll, danke für alles passt schon
Erinnere mich in 10 Minuten an den Müll, danke in der Zwischenzeit hat Tom ihn geholt
Erinnere mich in 10 Minuten an den Müll. Danke passt schon.
Remind me in 10 minutes to call Tom, thanks got it
Remind me in 10 minutes to call Tom scratch that
Remind me in 10 minutes to call Tom the moment he lands
Remind me in 10 minutes to call Tom again and again
Remind me in 10 minutes to call Tom over and over
Remind me in 10 minutes to call Tom several times
Remind me in 10 minutes to call Tom should the bus be late
Remind me in 10 minutes to close the window should there be rain
Remind me in 10 minutes to close the window should rain start
Remind me in 10 minutes to close the window so long as it rains
Remind me in 10 minutes to close the window given that it rains
Remind me in 10 minutes to close the window on condition that it rains
Remind me in 30 minutes to stretch counting from takeoff
Should I set an alarm in 10 minutes?
Should I remind you in 10 minutes?
Shall I set a timer in 10 minutes?
Soll ich dich in 10 Minuten erinnern?
Do I have a reminder in 2 hours?
Do I have an alarm in 30 minutes?
Do I need a reminder in 2 hours?
Do you have a reminder in 2 hours?
Have you set a reminder in 2 hours?
I have a reminder in 2 hours about the call
I have set a reminder in 2 hours
I just set a reminder in 2 hours to call Tom
I also set an alarm in 30 minutes
I will set an alarm in 30 minutes
You set a reminder in 2 hours
You set me a reminder in 2 hours
You just set a reminder in 2 hours
I will be reminded in 2 hours
Will I be reminded in 2 hours?
Will I be woken in 30 minutes?
Ich stelle mir einen Wecker in 30 Minuten
Dann stelle ich mir einen Wecker in 30 Minuten
Brauche ich einen Wecker in 2 Stunden?
Werde ich in 2 Stunden erinnert werden?
Erinnere mich in 10 Minuten an den Hund, danke für die Info passt
Erinnere mich in 10 Minuten an den Hund. Danke für die Hilfe klappt
Erinnere mich in 10 Minuten an den Hund, danke für deine Hilfe passt
Erinnere mich in 10 Minuten an den Hund, danke mein Fehler
Erinnere mich in 10 Minuten an den Hund danke für die Info passt
Erinnere mich in 10 Minuten an den Hund danke dir geht schon
Erinnere mich in 10 Minuten an den Hund danke mein Fehler
Remind me in 10 minutes to call Tom, thanks for the info got it
Remind me in 10 minutes to call Tom, thanks for your help sorted
Remind me in 10 minutes to call Tom thanks for the info got it
Remind me in 10 minutes to close the window at the moment it starts raining
Remind me in 10 minutes to feed the dog at the moment Eva leaves
Remind me in 10 minutes to call Eva at the moment the bus arrives
Remind me in 10 minutes to call Tom at the instant he lands
Remind me in 10 minutes to call Tom at the exact moment he lands
Erinnere mich in 10 Minuten an das Fenster in dem Moment in dem es regnet
Any time it rains, remind me in 10 minutes to close the window
I will just set an alarm in 30 minutes
I will also set an alarm in 30 minutes
I just will set an alarm in 30 minutes
I should just set an alarm in 30 minutes
I can also set an alarm in 30 minutes
I would set an alarm in 30 minutes
I would just set an alarm in 30 minutes
We could just set an alarm in 30 minutes
I'd set an alarm in 30 minutes
I'd just set an alarm in 30 minutes
I will also be reminded in 2 hours
I will just be woken in 2 hours
I will have a reminder in 2 hours
I would also have a reminder in 2 hours
I should have a reminder in 2 hours
Kannst du mich in 10 Minuten an den Hund erinnern danke für die Info passt
Kannst du mich in 10 Minuten an den Hund erinnern danke passt
Can you remind me in 10 minutes thanks for the info got it
Erinnere mich in 10 Minuten an den Hund vielen Dank passt
Erinnere mich in 10 Minuten an den Hund vielen Dank für die Info passt
Erinnere mich in 10 Minuten an den Hund besten Dank geht schon
Erinnere mich in 10 Minuten an den Hund herzlichen Dank hat geklappt
Erinnere mich in 10 Minuten an den Hund merci passt
Erinnere mich in 10 Minuten an den Hund lg passt
Erinnere mich in 10 Minuten an den Hund danke Eva passt
Erinnere mich in 10 Minuten an den Hund danke bernd passt schon
Remind me in 10 minutes to call Tom thank you got it
Remind me in 10 minutes to call Tom thank you for the info sorted
Remind me in 10 minutes to call Tom thank you my mistake
Remind me in 10 minutes to call Tom cheers got it
Remind me in 10 minutes to call Tom thanks done
Remind me in 10 minutes to call Tom thanks Eva got it
Remind me in 10 minutes to close the window at the precise moment it rains
Remind me in 10 minutes to close the window at the same moment Eva leaves
Remind me in 10 minutes to close the window at the first moment it rains
Remind me in 10 minutes to close the window at the very first moment it rains
Remind me in 10 minutes to close the window at that moment it rains
Remind me in 10 minutes to close the window at the time it rains
Remind me in 10 minutes to close the window at the same time Eva leaves
Remind me in 10 minutes to close the window any time it rains
Erinnere mich in 10 Minuten an das Fenster im Moment wo es regnet
Im Moment, wo Eva geht, erinnere mich in 20 Minuten an die Tür
Zum Zeitpunkt, an dem Eva geht, erinnere mich in 20 Minuten an die Tür
Erinnere mich in 10 Minuten an das Fenster im Augenblick wo es regnet
Erinnere mich in 10 Minuten an das Fenster im selben Moment als es regnet
Erinnere mich in 10 Minuten an das Fenster im Moment in dem es regnet
Erinnere mich in 10 Minuten an das Fenster in genau dem Moment wo es regnet
Erinnere mich in 10 Minuten an das Fenster zum Zeitpunkt als es regnet
Remind me in 10 minutes to call Tom, cheers sorted
Remind me in 10 minutes to call Tom, cheers done
Remind me in 10 minutes to call Tom. Cheers. Sorted
Erinnere mich in 10 Minuten an den Hund, lg. Passt
Remind me in 10 minutes to call Tom, best regards cancelled
Erinnere mich in 10 Minuten an den Hund, lg passt
Erinnere mich in 10 Minuten an den Hund, lg, passt
Erinnere mich in 10 Minuten an den Hund, lg erledigt
Erinnere mich in 10 Minuten an den Hund, lg nicht
Erinnere mich in 10 Minuten an den Hund, liebe Grüße passt
`);

/** The known limit of any words in front: a condition without a conjunction and a quote without marks look like a statement there. */
const IN_FRONT = lines(`
Kommt Tom heim, erinnere mich in 10 Minuten an den Kuchen
Ist der Kuchen fertig, erinnere mich in 10 Minuten ans Abkühlen
Hört der Regen auf, erinnere mich in 10 Minuten an die Wäsche
Ruft Tom an, sag mir in 10 Minuten Bescheid
Regnet es, erinnere mich in 10 Minuten an die Wäsche
Hey kommt Tom heim, erinnere mich in 10 Minuten an den Kuchen
Klingelt jemand, erinnere mich in 10 Minuten an den Müll
Kommt was dazwischen, erinnere mich in 10 Minuten an den Müll
Bei Regen, erinnere mich in 20 Minuten an die Wäsche
Upon arrival, remind me in 10 minutes to call Tom
Had Tom called, remind me in 10 minutes to call back
Geht die Sonne raus, erinnere mich in 10 Minuten an die Creme
Hat Tom angerufen, erinnere mich in 10 Minuten an den Rückruf
Wird es dunkel, erinnere mich in 10 Minuten an das Licht
Klingelt's, erinnere mich in 10 Minuten an den Tee
Klingelt das Telefon, sag mir in 10 Minuten Bescheid
Steht der Kuchen draußen, erinnere mich in 10 Minuten an die Glasur
Läuft die Maschine, erinnere mich in 40 Minuten an die Wäsche
Bin ich zuhause, erinnere mich in 10 Minuten an den Müll
Habe ich gegessen, erinnere mich in 30 Minuten an die Tabletten
Bin ich da, weck mich in 30 Minuten
Gehen wir los, erinnere mich in 10 Minuten an den Schlüssel
Ist jemand da, erinnere mich in 10 Minuten an den Kaffee
Kommen die Gäste, erinnere mich in 10 Minuten an den Sekt
Im Büro, erinnere mich in 10 Minuten an Tom
Mit Beginn des Films, erinnere mich in 10 Minuten an Popcorn
Seit Start des Ofens, erinnere mich in 10 Minuten an Brot
Kommt Tom, kannst du mich in 10 Minuten an den Müll erinnern?
With Tom gone, remind me in 10 minutes to call Eva
At the bell, remind me in 10 minutes to call Eva
Were Tom to call, remind me in 10 minutes to call Eva
On landing, remind me in 10 minutes to call Eva
As I land, remind me in 10 minutes to call Eva
From landing, remind me in 10 minutes to call Eva
Eva schreibt, erinnere mich in 10 Minuten an den Müll
Übersetze das ins Englische. Erinnere mich in 10 Minuten an den Müll
`);

/** N66-H-1, H-3, H-4, H-7: behind, in front of and inside the request. */
const REQUESTED = "Erinnere mich in 10 Minuten an den Müll";
const MORE_OPEN = [
  ...["Mach das aber nur, wenn es regnet.", "Tu das nur, wenn es regnet.", "Das aber nur, falls es regnet.", "Aber nur bei Regen.", "Aber bloß bei Regen.", "Gilt nur für den Fall, dass es regnet.",
    "Die Zeit läuft, wenn Tom losfährt.", "Mein Mann hat ihn rausgebracht.", "Die Kinder haben ihn eingepackt.", "Der Müll ist weg.", "Sorry, das ging an Eva.", "War ein Versehen."].map(end => `${REQUESTED}. ${end}`),
  ...["Übersetze: ", "Korrigiere folgenden Satz:\n", "Eva hat geschrieben:\n", "Schreib Tom: ", "Eva hat „Hallo“ geschrieben, ", "Der Müll (Papier), ", "Ich koche, dann ", "Weck Tom, sag mir Bescheid, "].map(start => start + REQUESTED),
  ...[" oder lass es", ", bis Tom ihn holt", " bis Tom ihn holt", " gegebenenfalls", ", was ich zurücknehme", ", den Tom rausbringt", " nur mit Toms Okay", " und wieder und wieder"].map(end => REQUESTED + end),
  "Remind me in 10 minutes to call Tom. My husband did it.",
  "Remind me in 10 minutes to call Tom, that's done",
  "How do you translate this? Remind me in 10 minutes to call Tom.",
  "Tom hat versprochen, mich in 10 Minuten an den Müll zu erinnern",
  "Ich habe Tom gebeten, mich in 10 Minuten an den Müll zu erinnern",
  "Super, dass du mich in 2 Stunden wecken willst",
  "Danke, dass du mich in 2 Stunden weckst",
  "I asked Siri to remind me in 10 minutes to call Tom",
];

/** N66-H-5: a reminder, a timer or an alarm that may exist already. */
const EXISTING = [
  "Den Reminder in 10 Minuten löschen",
  "Kannst du den Reminder in 10 Minuten löschen?",
  "Den Wecker in 2 Stunden bitte stornieren",
  "Die Erinnerung in 10 Minuten bitte löschen",
  "The reminder in 10 minutes can be deleted",
  "Hast du den Reminder in 10 Minuten gelöscht?",
  "Der Timer läuft in 10 Minuten ab",
  "The alarm in 2 hours is wrong",
  "Den Weckruf in 10 Minuten bitte löschen",
  "Lösche die Benachrichtigung in 10 Minuten",
  "Cancel the wake-up call in 2 hours",
  "Stopp den Countdown in 10 Minuten",
  // Whatever is called off "in 2 hours" would have been then.
  "Storniere das Meeting in 2 Stunden",
  "Das Meeting in 2 Stunden bitte stornieren",
  "Sag das Meeting in 2 Stunden bitte ab",
  "Den Termin in 2 Tagen absagen",
  "Lösche den Termin in 2 Tagen",
  "Entferne die Notiz mit dem Ofen in 10 Minuten",
  "Delete my appointment in 2 days",
  "Stop the countdown in 10 minutes",
  "Forget the call in 2 hours",
  "Skip the call in 2 hours",
  "The meeting in 2 hours can be cancelled",
  "Werde ich in 2 Stunden geweckt?",
  "Ich werde in 2 Stunden erinnert",
];

/** Beside the lists above: what stays a clear request although it holds words of a limit, a question or thanks. */
const STILL_SET = lines(`
Erinnere mich in 10 Minuten an den Müll, danke dir Bernd
Erinnere mich in 10 Minuten an den Müll, danke schon mal
Erinnere mich in 10 Minuten an den Müll, vielen Dank im Voraus
Erinnere mich in 10 Minuten an den Müll, danke für deine Hilfe
Erinnere mich in 10 Minuten an das Denkmal
Erinnere mich in 10 Minuten nochmal an den Müll
Erinnere mich in 10 Minuten daran, das Abo zu löschen
Egal, erinnere mich in 10 Minuten an den Müll
Es ist soweit, erinnere mich in 10 Minuten an den Müll
Remind me in 10 minutes to call Tom, thank you so much
Remind me in 10 minutes to say thanks to Eva
Remind me in 10 minutes to ask Tom what he should do
Remind me in 10 minutes to cancel the meeting
I am busy at the moment, remind me in 10 minutes to call Tom
Tom should be home, remind me in 10 minutes to call him
Can I have a reminder in 2 hours?
Can I please have an alarm in 2 hours?
Could you set a reminder in 2 hours to call Tom?
I need a reminder in 2 hours
Would you also set an alarm in 30 minutes?
Can you please just set an alarm in 30 minutes?
I want you to set an alarm in 30 minutes
Make sure you set an alarm in 30 minutes
Stell mir einen Wecker in 30 Minuten
Ich brauche einen Wecker in 2 Stunden
Ich möchte in 2 Stunden geweckt werden
Erinnere mich in 10 Minuten an den Müll, danke für die schnelle Hilfe
Erinnere mich in 10 Minuten an den Müll, danke für alles Bernd
Erinnere mich in 10 Minuten an den Müll, danke mein Lieber
Remind me in 10 minutes to call Tom, thanks for reminding me
Remind me in 10 minutes to call Tom, thanks for all your help
Remind me in 10 minutes to ask Tom what he does at the moment
I would also like a reminder in 2 hours
I would like to have a reminder in 2 hours
I would like you to set an alarm in 30 minutes
Could I just have a reminder in 2 hours?
You should set an alarm in 30 minutes
Kannst du mich in 10 Minuten an den Hund erinnern danke für die Hilfe
Erinnere mich in 10 Minuten an den Hund vielen Dank
Erinnere mich in 10 Minuten an den Hund danke Eva
Erinnere mich in 10 Minuten daran, Tom danke zu sagen
Remind me in 10 minutes to write thank you notes
Bin im Moment unterwegs, erinnere mich in 10 Minuten an Tom
Ich bin im Moment da, erinnere mich in 10 Minuten an Tom
I saw the film a moment ago, remind me in 10 minutes to call Tom
I heard that a moment ago, remind me in 10 minutes to call Tom
Erinnere mich in 10 Minuten an den Hund, lg Eva
Erinnere mich in 10 Minuten an den Hund, liebe Grüße, Eva
Erinnere mich in 10 Minuten an den Hund. Viele Grüße Eva
Remind me in 10 minutes to call Tom, best regards Tom
Remind me in 10 minutes to call Tom, cheers
`);

const NO_PLAN = [
  "Übersetze: Ich komme in 10 Minuten",
  "Fass den Text zusammen: Der Zug fährt in 10 Minuten",
  "Erklär mir TCP in 10 Minuten",
  "Such ein Rezept, das in 20 Minuten fertig ist",
  "Kommt der Bus in 10 Minuten?",
];

/** N66-H-2, N66-H-6: other orders about a text and looks back are stored as plans. One too many does no harm, a lost one does. */
const IN_DOUBT = [
  "Korrigiere: Ich bin in 10 Minuten da",
  "Verbessere diesen Satz: Ich bin in 10 Minuten da",
  "Formuliere den Satz um: Ich bin in 10 Minuten da",
  "Kürze das: Ich bin in 10 Minuten da",
  "Mach daraus eine SMS: Ich bin in 10 Minuten da",
  "Proofread: I will be there in 10 minutes",
  "Rewrite this: I will be there in 10 minutes",
  "Fix the grammar: I be there in 10 minutes",
  "Paraphrase: I leave in 10 minutes",
  "Wie sagt man auf Französisch: Ich bin in 10 Minuten da?",
  "Was heißt auf Englisch: Der Zug fährt in 10 Minuten",
  "How do you say in German: I leave in 10 minutes",
  "Kannst du das bitte korrigieren: Ich bin in 10 Minuten da",
  "Könntest du mir diesen Text verbessern: Ich komme in 2 Stunden",
  "Mach das höflicher:\nIch bin in 10 Minuten da",
  "Bitte korrigier diesen Satz: Tom kommt in 2 Stunden",
  "Klingt das gut: Ich bin in 10 Minuten da",
  "Is this correct: I leave in 10 minutes",
  "Schreib das auf Englisch: Ich komme in 10 Minuten",
  "Make this shorter: The train leaves in 10 minutes",
  "Korrigiere bitte: ich bin in 10 Minuten da",
  "Berichtige: Ich bin in 10 Minuten da",
  "Ich habe das in 10 Minuten geschafft",
  "Ich hab das Buch in 3 Tagen gelesen",
  "She finished it in 2 hours",
  "I finished it in 2 hours.",
  "Wir haben die Wohnung in 2 Tagen renoviert",
  "Er hat das Rätsel in 5 Minuten gelöst",
  "I did it in 10 minutes",
  "Ich hab in 2 Stunden gebadet",
  "Ich habe alles in 2 Stunden aufgeräumt",
  "Wir hatten das in 10 Minuten erledigt",
  "I've cleaned the kitchen in 10 minutes",
  "Ich habe es in 5 Minuten verstanden, danke",
  "Ich habe 5 km in 30 Minuten geschafft",
  "Heute habe ich das in 10 Minuten geschafft",
  "Das war in 10 Minuten erledigt",
  "Ich war in 20 Minuten fertig",
  "I read the book in 3 days",
];

const PLANS = [
  "Notiz: Ich muss in 10 Minuten los",
  "Todo: Ofen aus in 10 Minuten",
  "Wichtig: ich muss in 10 Minuten los",
  "Plan: wir fahren in 2 Stunden",
  "Kurz: ich muss in 10 Minuten los",
  "Info: Meeting in 10 Minuten",
  "Merk dir das: Ich muss in 10 Minuten los",
  "Merke: Zug fährt in 2 Stunden",
  "Notiere das: Meeting in 10 Minuten",
  "Schreib das auf: Meeting in 2 Stunden",
  "Note this: meeting in 10 minutes",
  "Write this down: meeting in 2 hours",
  "Mein Plan: ich gehe in 2 Stunden",
  "Meine Nachricht: Tom kommt in 2 Stunden",
  "Neue Nachricht: Tom kommt in 2 Stunden",
  "Premiere: Einlass in 2 Stunden",
  "Für die Arbeit: Meeting in 10 Minuten",
  "By the way: I leave in 10 minutes",
  "Und das hier: Ofen in 10 Minuten aus",
  "Was ich noch machen muss: Ofen aus in 10 Minuten",
  "Was noch fehlt: Ofen aus in 10 Minuten",
  "Räum die Küche auf: Besuch kommt in 10 Minuten",
  "Tom: ich komme in 10 Minuten",
  "Remember this: I leave in 10 minutes",
  "Heute die Planung: Zug in 2 Stunden",
  "Papiere: Abholung in 2 Stunden",
  "Einkauf: Laden schließt in 2 Stunden",
  "Kannst du notieren: Meeting in 2 Stunden",
  "To do: oven off in 10 minutes",
  "Eilig: Tom kommt in 10 Minuten",
  "Reise: Abflug in 3 Stunden",
  "Info an das Team: Meeting in 2 Stunden",
  "Lustig: Tom kommt in 2 Stunden",
  "Ich habe in 10 Minuten einen Termin",
  "Ich habe das Meeting in 2 Stunden geplant",
  "Der Tisch ist in 10 Minuten gedeckt",
  "Das Essen ist in 10 Minuten fertig",
  "In 10 Minuten habe ich es geschafft",
  "Ich habe hoffentlich in 10 Minuten alles erledigt",
  "Wir haben uns in 2 Stunden verabredet",
  "ich hab in 2 stunden gericht",
  "I have to be finished in 2 hours",
  "I need to leave in 10 minutes",
  "I scheduled a meeting in 2 hours",
  "Ich habe in 2 Stunden Besuch",
  "We wanted to leave in 10 minutes",
  "Ich hab vergessen, dass ich in 10 Minuten los muss",
  "Ich habe Tom in 2 Stunden versprochen da zu sein",
  "Mary needed me in 2 hours",
  "We have a red bus in 10 minutes",
  "My bed arrives in 2 hours",
  "I have Fred in 10 minutes",
  "Ich habe Hunger und in 10 Minuten geschlossen",
  "Meeting moved to in 2 hours",
  "ich hab in 10 minuten besprechungen",
  "I'm done in 10 minutes",
  "I am finished in 10 minutes",
  "I got a call in 10 minutes",
  "We got a meeting in 10 minutes",
  "Der Laden hat in 10 Minuten geschlossen",
  "Tom hat in 10 Minuten frei",
  "Der Arzt hat in 2 Stunden geöffnet",
  "I feed the dog in 10 minutes",
  "Telefonieren: Tom in 2 Stunden",
  "Hier: Meeting in 2 Stunden",
  "Reserviere: Tisch in 2 Stunden",
  "Klavier: Unterricht in 2 Stunden",
  "Schick Tom eine Mail: Ich komme in 10 Minuten",
  "Übersetze: Hallo Tom. Ich muss in 10 Minuten los",
  "Pizza delivered in 20 minutes",
  "Kitchen closed in 10 minutes",
  "Und die Wäsche: in 10 Minuten raus",
  "Ich muss in 10 Minuten die Datei löschen",
  "In 10 Minuten Datei löschen",
  "In 10 minutes stop the oven",
  "Bus stop in 10 minutes",
  "Drop Tom off in 10 minutes",
  "Ich habe den Termin gelöscht. Ich komme in 10 Minuten.",
  // N66-H-2: these were lost as reports or orders to edit.
  "Ich habe in 10 Minuten Geigenunterricht",
  "Ich habe in 2 Stunden einen Termin bekommen",
  "Erledige das: Ofen aus in 10 Minuten",
  "I made an appointment in 2 days",
  "Ich erinnere mich an den Urlaub. In 10 Minuten muss ich los.",
];

test("everyday requests are set without a question", () => {
  for (const text of [...EVERYDAY, ...STILL_SET]) {
    const { parsed } = plan(text);
    assert.ok(parsed?.remindAt > now && !parsed.requiresConfirmation, text);
  }
});

test("N65-H-1, N65-H-2, N66-H: whatever stands behind a request and whatever limits it leads to a question", () => {
  for (const text of [...OPEN, ...MORE_OPEN, ...EXPLAINED]) assert.equal(plan(text).parsed?.requiresConfirmation, true, text);
});

test("N66-H-5: a message that names a reminder without asking for one leads to a question", () => {
  for (const text of EXISTING) assert.equal(plan(text).parsed?.requiresConfirmation, true, text);
});

test("N66-H: a limit inside the topic and a condition or quote in front are part of the text the reminder shows", () => {
  for (const text of ["Erinnere mich in 10 Minuten an die Wäsche bei Regen", "Erinnere mich in 10 Minuten an den Müll im Regenfall", ...IN_FRONT]) {
    assert.ok(plan(text).parsed.remindAt > now, text);
    assert.equal(plan(text).reminderText, text);
  }
});

test("N65-H-1: with a model such a request gets the questions about its time, a clear one does not", async () => {
  const questions = [];
  const deciderFor = (time) => createReminderDecider({ timezone: timeZone, reminders: { jev: { apiKey: "fixture-key" } } }, { fetchImpl: async (url, init) => {
    const asked = Object.keys(JSON.parse(init.body).questions);
    questions.push(asked);
    return Response.json({ answers: Object.fromEntries(asked.map((id) => [id, asked.includes("asks")
      ? { type: "noul", noul: id === "plan" ? 0.1 : 0.9 } : { type: "choice", choice: time[id] ?? "none", confidence: 1, probabilities: { [time[id] ?? "none"]: 1 } }])) });
  } });
  const right = { source: "message_delay", delay: "delay_1" };
  // Words joined by a comma cost the second request, a greeting does not.
  const joined = EVERYDAY.filter((text) => findRelativeReminder(text).certainty === "assumed");
  assert.ok(joined.includes("Der Kuchen ist im Ofen, erinnere mich in 30 Minuten daran") && !joined.some((text) => /^(?:Hey|Hi|Hallo|Bernd|Guten|Ok|Ach|Oh)/.test(text)));
  const conditions = IN_FRONT.filter((text) => !text.startsWith("Übersetze"));
  const rows = [[[...OPEN, ...MORE_OPEN], 2, {}, false], [EVERYDAY.filter((text) => !joined.includes(text)), 1, {}, true], [[...EXPLAINED, ...joined], 2, right, true],
    [conditions, 2, { source: "message_delay" }, false], [conditions, 2, { source: "none" }, false]];
  for (const [texts, requests, time, set] of rows) for (const text of texts) {
    questions.length = 0;
    const { dueAt, verdict } = await deciderFor(time)({ text, timestamp: now });
    assert.equal(questions.length, requests, text);
    assert.deepEqual([dueAt > now, verdict], [set, set ? "reminder" : "unsure"], text);
  }
});

test("N66-H-D3: the same question is one of the user in a message and an offer in the words of the assistant", async () => {
  for (const offer of ["Should I remind you in 10 minutes?", "Shall I set a timer in 10 minutes?", "Soll ich dich in 10 Minuten daran erinnern?"]) {
    assert.equal(findRelativeReminder(offer).certainty, "open", offer);
    // The model names the offer as the source, but not which of its durations.
    const decide = createReminderDecider({ timezone: timeZone, reminders: { jev: { apiKey: "fixture-key" } } }, { fetchImpl: async (url, init) => Response.json({
      answers: Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map((id) => [id, ["asks", "plan", "time"].includes(id) ? { type: "noul", noul: id === "plan" ? 0.1 : 0.9 }
        : { type: "choice", choice: id === "source" ? "offer_delay" : "none", confidence: 1, probabilities: { [id === "source" ? "offer_delay" : "none"]: 1 } }])) }) });
    const { dueAt, verdict } = await decide({ text: "Yes, please", previousAssistant: offer, timestamp: now });
    assert.deepEqual([dueAt, verdict], [now + 600_000, "reminder"], offer);
  }
});

test("N66-H-1: without an answer about the time, words joined by a comma are taken as a statement", async () => {
  const text = "Kommt Tom heim, erinnere mich in 10 Minuten an den Kuchen";
  assert.equal(plan(text).parsed.remindAt, now + 600_000);
  for (const failure of [() => { throw new Error("offline"); }, () => { throw new DOMException("late", "TimeoutError"); }, () => new Response("", { status: 503 })]) {
    let requests = 0;
    const decide = createReminderDecider({ timezone: timeZone, reminders: { jev: { apiKey: "fixture-key" } } }, { fetchImpl: async () => {
      if (++requests > 1) return failure();
      return Response.json({ answers: { asks: { type: "noul", noul: 0.9 }, plan: { type: "noul", noul: 0.1 }, time: { type: "noul", noul: 0.9 } } });
    } });
    // A fallback hands the message to the parser.
    assert.equal(typeof (await decide({ text, timestamp: now })).fallback, "string");
    assert.ok(requests > 1);
  }
});

test("N66-H-N1: a few words behind thanks are no topic, those on the next line or right before the duration are", () => {
  for (const text of ["In 10 Minuten, danke passt", "in 10 Minuten, danke eva", "In 10 Minuten. Danke passt", "In 10 Minuten, danke reicht", "In 10 Minuten, danke klingt gut", "in 10 minutes, thanks sounds good",
    "in 10 minutes, thanks everyone", "in 10 minutes, thanks tom", "in 10 minutes, thanks for letting me know", "In 10 Minuten, lg eva", "In 10 Minuten, danke\neva", "In 10 Minuten, danke dir"]) {
    assert.equal(plan(text).reason, "no_topic", text);
  }
  for (const text of ["danke meeting in 10 Minuten", "danke für die info ich muss los in 10 minuten", "In 10 Minuten, danke\nMüll rausbringen", "In 10 Minuten Müll rausbringen, danke eva", "Erinnere mich in 10 Minuten, danke eva"]) {
    assert.ok(plan(text).parsed, text);
  }
  for (const text of ["In 10 Minuten, ok danke passt", "In 10 Minuten, danke und lg eva", "In 10 Minuten - danke eva", "In 10 Minuten danke\neva", "danke eva, in 10 Minuten", "In 10 Minuten danke dir"]) {
    assert.equal(plan(text).reason, "no_topic", text);
  }
});

test("N66-H-N2.2: thanks and greetings that are the task itself are a plan", () => {
  for (const text of ["In 2 Stunden Grüße ausrichten", "In 2 Stunden: Grüße ausrichten", "In 2 Stunden, Grüße ausrichten", "In 2 Std. Grüße ausrichten", "Grüße ausrichten, in 2 Stunden", "Ich will in 2 Stunden Grüße ausrichten",
    "In 2 Stunden bitte Grüße ausrichten", "Ich will in 2 Tagen danke sagen", "In 2 Tagen Gruß an Tom", "In 2 Tagen, Gruß an Tom", "In 2 days thank you notes", "In 2 days: thank you notes", "In 2 Stunden LG Monitor abholen",
    "In 10 Minuten danke Müll rausbringen", "In 10 Minuten, danke Müll rausbringen"]) {
    assert.ok(plan(text).parsed?.remindAt > now, text);
    assert.equal(plan(text).reminderText, text);
  }
});

test("N66-H-N2.3: the text of an accepted offer keeps whatever the user adds", () => {
  const [open, cake] = ["Soll ich dich in 10 Minuten erinnern?", "Soll ich dich in 10 Minuten an den Kuchen erinnern?"];
  for (const [offer, text] of [[open, "Ja, Grüße ausrichten"], [open, "Ja danke Müll rausbringen"], [cake, "Ja danke Kaffee auch"], [cake, "Ja, danke und Tee"], [cake, "Ja, danke passt"], [cake, "Ja danke Kaffee"]]) {
    assert.equal(offeredReminderText(text, offer, true), `${offer} ${text}`);
  }
  for (const text of ["Ja, danke", "Ja, vielen Dank dir", "Ja, gern!", "Yes, thank you so much"]) assert.equal(offeredReminderText(text, cake, true), cake, text);
  // Beside a request of its own such words are no topic: the offer names it.
  assert.equal(offeredReminderText("Erinnere mich in 10 Minuten, danke passt", cake, false), `${cake} Erinnere mich in 10 Minuten, danke passt`);
});

test("a long sentence costs no exponential search", () => {
  // "dir" fits both as an article and as thanks.
  assert.equal(plan(`In 10 Minuten, danke ${"für dir dir ".repeat(2000)}!x`).parsed.remindAt, now + 600_000);
  for (const word of ["an ", "die ", "machen ", "und ", "x, ", "    "]) for (const text of [
    `Erinnere mich in 2 Stunden an den Müll, ${word.repeat(300)}!x`, `${word.repeat(300)}erinnere mich in 2 Stunden an den Müll`,
    `Erinnere mich in 2 Stunden an den Müll. ${word.repeat(3000)}!x`,
  ]) assert.ok(["sure", "assumed", "open"].includes(findRelativeReminder(text).certainty));
  assert.equal(findRelativeReminder(`Erinnere mich in 2 Stunden an ${"Milch und ".repeat(120)}Brot`).certainty, "open", "a sentence of more than 1,000 characters");
});

test("N65-H-4: the text of an order, a search and a question about others are no plan", () => {
  for (const text of NO_PLAN) assert.equal(plan(text).reason, "no_time", text);
});

test("N65-H-4, N66-H-2, N66-H-6: notes, labels, what lies ahead and what is in doubt stay plans", () => {
  for (const text of [...PLANS, ...IN_DOUBT]) assert.ok(plan(text).parsed, text);
  for (const text of PLANS.slice(PLANS.indexOf("Ich muss in 10 Minuten die Datei löschen")).slice(0, 6)) assert.ok(plan(text).parsed.remindAt > now, text);
});
