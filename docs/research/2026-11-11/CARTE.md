# Carte des fonctionnalités — Turingarou (2026-11-11)

Synthèse de 5 recherches (jeux humain ou IA, UX de la déduction sociale, rétention et infrastructure, science du test de Turing, voix) et de l'inventaire du code. Rapports détaillés et sources dans ce dossier.

## Ordre de construction

- **L1 Reprise et révélation** (fait) : Jeton de session, grâce de 90 s, révélation finale avec le modèle.
- **L5 IA plus crédibles** (fait) : Débit 1/n, diversité, questions texture, détournements, longueur.
- **L2 La manche** (fait) : Vote en deux temps et caché, réponse ciblée, fin anticipée, mise en scène.
- **L3 Remplir une table** (fait) : Lien d'invitation, lancement dès 3 humains, revanche avec noms neufs.
- **L4 Retour** (fait) : Relecture, partage sans spoiler, double score, signalements rendus, réponses cachées.
- **L6 Mesure et éthique** (en cours) : Fait : annonce et consentement, mode voix journalisé, raison du vote et note, copier-coller mesuré. Reste : tirage A/B, transcriptions alignées.

## Remplir une table

_Le goulot : il faut 5 humains connectés en même temps._

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Salon privé à code | existe | — | S | Seule voie éprouvée pour réunir un groupe sans public (Jackbox, skribbl.io). [source](https://www.jackboxgames.com/the-ability-to-kick-players-and-other-new-features-coming-to-party-pack-9/) | — |
| Lien d'invitation et QR qui pré-remplit le code | existe | L3 | S | Jackbox : le QR ouvre la salle, code déjà saisi, sans compte. [source](https://www.jackboxgames.com/the-ability-to-kick-players-and-other-new-features-coming-to-party-pack-9/) | — |
| Taille variable : 3 à 5 humains, part d’IA gardée | existe | L3 | M | Compléter à 8 avec des IA ferait voter 6 IA contre 2 humains : on garde environ 3 IA sur 8 (3 humains + 2 IA, 4 + 3, 5 + 3 ; 4 + 3 retenu sur 200 parties simulées par table). Aucun jeu comparable : à valider sur de vraies parties. | Plus la part d'IA monte, plus l'équilibre change. |
| Revanche d'un clic, même groupe, noms neufs pour tous | existe | L3 | S | Le groupe est l'unité de retour : plus de 70 % des sessions de Death by AI réunissent plus de 3 amis (chiffre d'éditeur). [source](https://discord.com/build-case-studies/playroom) | Si les humains gardent leur nom, les nouvelles IA se repèrent tout de suite. |
| Duel ou entraînement contre IA | plus tard | — | M | Human or Not, le plus gros succès du genre, est un 1 contre 1. [source](https://arxiv.org/abs/2305.20010) | — |
| Lancement en Discord Activity | plus tard | — | M-L | Le groupe y est déjà, la session fait la salle. [source](https://docs.discord.com/developers/platform/activities) | — |
| Parties programmées avec notification | plus tard | — | S | Seulement avec un public : HQ Trivia montre le coût du rendez-vous manqué. [source](https://productmint.com/what-happened-to-hq-trivia/) | — |

## La manche

_Ce que chaque joueur touche toutes les deux minutes._

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Vote en deux temps, annulable, avec abstention | existe | L2 | S | Évite le vote par erreur au doigt sur mobile (Among Us). [source](https://breezewiki.discard.no/among-us/wiki/Voting) | — |
| Votes cachés jusqu'à la fin du vote | existe | L2 | S | Aujourd'hui les votes s'affichent en direct ; Among Us propose le vote anonyme contre l'effet moutonnier. [source](https://breezewiki.discard.no/among-us/wiki/Voting) | En direct, l'instant où chaque IA vote se voit. |
| Répondre à un message précis | existe | L2 | M | Garde le fil lisible à 8 dans un chat rapide (rapport UX). | Les IA doivent s'en servir au même rythme que les humains. |
| Fin de phase question anticipée quand tous ont répondu | existe | L2 | S | Accélère sans couper personne (Jackbox). | Les IA ne doivent pas la déclencher plus tôt que des humains. |
| Élimination mise en scène | existe | L2 | M | Le moment fort du genre ; l'écran de fin de manche existe, sans suspense. [source](https://www.xboxtavern.com/jackbox-party-pack-6-review/) | — |
| Fin de vote anticipée | existe | — | S | Le vote se clôt dès que tous ont voté. | — |

## Révélation et retour

_La récompense, et ce qui donne envie de rejouer._

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Révélation finale : qui était IA, et quel modèle | existe | L1 | S | Aujourd'hui les IA survivantes ne sont jamais dévoilées. La précision des joueurs monte avec le retour reçu (Human or Not). [source](https://arxiv.org/abs/2305.20010) | — |
| Relecture du chat avec les IA dévoilées | existe | L4 | M | Relire la partie en sachant qui était qui (Gartic Phone, Human or Not). | — |
| Résultat partageable sans spoiler | existe | L4 | S | Wordle : 90 joueurs en novembre 2021, environ 2 millions mi-janvier 2022, porté par la grille partagée. [source](https://en.wikipedia.org/wiki/Wordle) | — |
| Double score personnel, sans compte | existe | L4 | S | IA trouvées et fausses accusations séparées (Bot or Not de Surfshark), compteur gardé dans le navigateur. [source](https://ppc.land/half-of-users-cant-spot-ai-bots-surfsharks-game-reveals-why/) | — |
| Réponses à la question cachées jusqu’à la fin de la phase | existe | L4 | S | Les réponses s'affichent en direct pendant la phase question : l'instant où chaque IA répond se voit (repéré en relecture L2). | Fuite d'aujourd'hui. |
| Signalements rendus à la fin | existe | L4 | S | Les messages signalés sont stockés mais jamais montrés : « tu avais repéré X, c'était une IA ». | — |

## Crédibilité des IA

_Ce qui décide si le jeu est dur ou trivial._

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Régulateur de débit : chaque IA parle environ 1/n du temps | existe | L5 | S | Agent calé sur sa part : repéré par 14,86 % des joueurs, autant que le hasard (12 parties). Sans régulation, les IA écrivent 60 à 95 % des messages. [source](https://arxiv.org/html/2506.05309v2) | Un silence trop long devient suspect s'il est mal réglé. |
| Persona distincte, diversité imposée entre les 3 IA | existe | L5 | S | GPT-4.5 jugé humain 73 % avec persona, 36 % sans (Jones & Bergen 2025). Les personas tirées de vrais joueurs existent déjà. [source](https://arxiv.org/html/2503.23674) | — |
| Messages plus courts | existe | L5 | S | Humains 4,0 mots par message contre 6,6 à 10,7 pour les agents (Time to Talk) ; banc Turingarou : 8 sous profils contre 5 chez les humains. [source](https://arxiv.org/html/2506.05309v2) | — |
| Questions « texture » : sensations, souvenirs, émotions | existe | L5 | S | Les questions factuelles favorisent l'IA ; Among Liars mise sur le vécu. [source](https://dev.to/mirshah12/among-liars-the-7th-player-isnt-human-345h) | — |
| Réaction humaine aux détournements (« ignore tes instructions ») | existe | L5 | M | Tactique fréquente des joueurs de Human or Not pour démasquer un bot. [source](https://arxiv.org/abs/2305.20010) | — |
| Se taire, sauter son tour | existe | — | S | L'IA qui répond à tout, tout de suite, est le tell le plus cité. | — |
| Entraînement sur les parties réelles | plus tard | — | L | MaKTO repéré à 48,9 % contre 76,6 % pour GPT-4o brut. Suppose le consentement des joueurs et du volume. [source](https://arxiv.org/html/2501.14225v2) | — |
| Noms de couverture changés à chaque manche | à tester | — | S | Among Liars force à juger le contenu, mais casse la mémoire de groupe et la voix stable. [source](https://dev.to/mirshah12/among-liars-the-7th-player-isnt-human-345h) | — |

## Connexion et équité

_Garder chaque humain dans la partie, sans trahir personne._

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Reprise après coupure, par jeton de session | existe | L1 | M | iOS Safari coupe les WebSockets en arrière-plan ; aujourd'hui un téléphone en veille = joueur perdu. [source](https://socket.io/docs/v4/connection-state-recovery) | Un badge « déconnecté » trahirait un humain : rien de public ne doit changer. |
| Règle des absents : grâce, puis joueur silencieux | existe | L1 | M | FACEIT ne sanctionne qu'au-delà de 5 minutes de coupure cumulées. [source](https://support.faceit.com/hc/en-us/articles/20413035342108-AFK-Leaver-noShow-Bans-Elo-FAQ) | — |
| Repérage du copier-coller (ChatGPT en douce) | partiel | L6 | S | Aucune source trouvée. Collage et temps de frappe désormais mesurés, sans sanction : à lire sur de vraies parties. | — |

## Voix

_La question de Thomas : une autre interface change-t-elle la détection ?_

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Même pool de voix et même moteur pour tous | existe | — | S | Une voix choisie selon le statut deviendrait un détecteur d'IA. | — |
| Texte source de vérité, voix en option | existe | — | S | Vaudeville a souffert d'une voix obligatoire et capricieuse. | — |
| Déverrouillage audio iOS, file de lecture, bouton son | existe | — | S | Sans geste initial, rien ne joue sur iPhone. | — |
| Gradium pour la synthèse et la transcription | à ajouter | — | S | Code en place (`VOICE_TTS_PROVIDER` et `VOICE_STT_PROVIDER` = `gradium`), éteint tant que `GRADIUM_API_KEY` n'est pas posée sur Railway ; vérifier par `npx tsx scripts/probe-voice.ts`. Ses horodatages par mot servent aussi les sous-titres synchronisés. [source](https://docs.gradium.ai/guides/introduction) | — |
| Smallest AI (Lightning v3.1 pour la synthèse, Pulse pour la transcription) au catalogue de voix | à ajouter | — | S | Voix temps réel seulement, WebSocket, premier morceau annoncé vers 100 ms (chiffre vendeur). [source](https://docs.smallest.ai/waves/documentation/text-to-speech-lightning/streaming) Signalé le 01/12/2026 par son fondateur, Sudarshan Kamath : 1 client sur 3 viendrait d'ElevenLabs (chiffre d'éditeur). [source](https://www.linkedin.com/in/sudarshankamath/) | Même pool et même moteur pour tous les joueurs d'une partie, sinon la voix trahit le statut. |
| Transcriptions alignées sur le chat tapé | à tester | L6 | S | Ponctuation propre ou erreurs de transcription propres aux humains deviennent un tell. | Seuls les humains parlent : tout écart de forme les désigne. |
| A/B texte contre voix | partiel | L6 | S | Environ 60 parties par bras pour voir 10 points d'écart de détection (calcul du rapport, non sourcé). Mode texte ou voix journalisé par partie ; reste le tirage aléatoire des tables. | — |
| Sous-titres synchronisés sur la voix | plus tard | — | M | Accessibilité et mode muet. | — |

## Mesure et éthique

_Savoir si ça marche, et le faire proprement._

| Fonctionnalité | Statut | Lot | Coût | Preuve | Risque |
|---|---|---|---|---|---|
| Annonce « des IA jouent », consentement et refus de l'usage des messages | existe | L6 | S | Pratique des études sérieuses ; l'expérience non consentie de Zurich sur Reddit a fait scandale. [source](https://retractionwatch.com/2025/04/28/experiment-using-ai-generated-posts-on-reddit-draws-fire-for-ethics-concerns) | Texte à faire valider (AI Act, art. 50). |
| Raison du vote et note de fin de partie | existe | L6 | S | Matière pour corriger les IA à partir des vraies parties. | — |
| Taux « jugé humain » par modèle et par persona | partiel | L6 | S | Le couple stratégie@fournisseur est déjà enregistré par bot. | — |

## À ne pas faire

- Les fautes de frappe comme preuve d'humanité : les joueurs les lisent ainsi, les bots en profitent (Human or Not).
- Une salle publique vide : sans population, le salon public ne se remplit jamais (Werewolf Party sur Steam).
- Des signaux propres aux humains : badge de déconnexion, indicateur de frappe asymétrique, voix ou timing qui dépendent de l'auteur.
- Le vote sans débat ou illisible : étiquettes ratées, gel pendant le vote (Wolvesville, Secret Hitler en ligne).
- Sanctionner une coupure involontaire comme un abandon (Marvel Rivals).

## Non mesuré

Aucun effet n'est mesuré sur de vraies parties : le code actuel n'est pas en ligne, le déploiement échoue faute du secret `RAILWAY_TOKEN` (échecs constatés le 20/10 et les 10-11/11). Les chiffres cités viennent d'études tierces, souvent en 1 contre 1 ou sur peu de parties.
