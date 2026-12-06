# Stock du chalet

Chaque soir, un fichier `journal/AAAA-MM-JJ.json` est ajouté (ventes, réassorts, corrections).
Le workflow « Stock admin » l'applique au stock de l'admin du site, puis écrit l'état à jour dans `etat.json`.
Les commits de ce dossier portent `[skip netlify]` : ils ne relancent pas le site.
