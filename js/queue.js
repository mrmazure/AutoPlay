export const Queue = (() => {
    let items = [];
    let loopMode = false;

    // Tirage sans répétition : tous les titres d'un dossier passent avant qu'un
    // seul ne revienne, et un nouveau tour évite les derniers titres du précédent.
    // Le suivi est partagé entre les copies d'un même dossier dans la playlist.
    const tirages = new Map(); // clé dossier → { restants: Set(noms), recents: [noms] }
    const pickFrom = (folder) => {
        const files = folder._files;
        if (!files || !files.length) return null;
        const cle = folder.name + "|" + files.length;
        if (!tirages.has(cle)) tirages.set(cle, { restants: new Set(), recents: [] });
        const suivi = tirages.get(cle);
        let choix = files.filter(f => suivi.restants.has(f.name));
        if (!choix.length) {
            choix = files;
            suivi.restants = new Set(files.map(f => f.name));
        }
        const neufs = choix.filter(f => !suivi.recents.includes(f.name));
        if (neufs.length) choix = neufs;
        const file = choix[Math.floor(Math.random() * choix.length)];
        suivi.restants.delete(file.name);
        suivi.recents.push(file.name);
        while (suivi.recents.length > Math.floor(files.length / 2)) suivi.recents.shift();
        return file;
    };

    return {
        add(list) { items.push(...list); },
        next() {
            if (!items.length) return null;
            const item = items[0];
            // Emplacement non rempli (fichier manquant) : on le saute.
            if (item._placeholder) { items.shift(); return this.next(); }
            if (item._isFolder) {
                if (!item._files.length) { items.shift(); return this.next(); }
                // Le fichier a été pré-tiré à l'avance (cf. ensurePicks) pour que
                // l'éditeur de mix puisse l'éditer ; repli si jamais absent.
                const file = item._picked || pickFrom(item);
                items.shift();
                if (loopMode) {
                    // Re-tirage : le prochain passage du dossier jouera un autre titre.
                    item._picked = pickFrom(item);
                    items.push(item);
                } else {
                    item._picked = null;
                }
                return file;
            }
            const picked = items.shift();
            if (loopMode) items.push(picked);
            return picked;
        },
        peek: () => items[0] || null,
        all: () => items,
        remove(idx) { items.splice(idx, 1); },
        replaceAt(idx, item) { if (idx >= 0 && idx < items.length) items[idx] = item; },
        // Duplique l'item à l'index idx (copie insérée juste après).
        duplicate(idx) {
            const it = items[idx];
            if (!it) return;
            let dup;
            if (it._isFolder) {
                // Partage la liste de fichiers ; nouveau tirage indépendant.
                dup = { _id: crypto.randomUUID(), name: it.name, _isFolder: true, _files: it._files, _dur: null, type: "folder", _picked: null };
            } else if (it._isUrl) {
                dup = { _id: crypto.randomUUID(), name: it.name, _url: it._url, _isUrl: true, type: it.type, _dur: it._dur || null };
                if (it._mix) dup._mix = { ...it._mix };
            } else if (it._placeholder) {
                dup = { ...it, _id: crypto.randomUUID() };
                if (it._mix) dup._mix = { ...it._mix };
                if (it._mixByName) dup._mixByName = { ...it._mixByName };
            } else {
                // Fichier/Blob : slice() partage les données (pas de copie mémoire).
                dup = it.slice(0, it.size, it.type);
                dup.name = it.name;
                dup._id = crypto.randomUUID();
                dup._dur = it._dur;
                if (it._mix) dup._mix = { ...it._mix };
                if (it._wave) dup._wave = it._wave;
                // Résultat CueRT et mesures : mêmes données audio, inutile de les refaire.
                ["_cuert", "_cuertLe", "_ancreMs", "_sonMs", "_tags", "_lufs", "_crete"].forEach(k => { if (it[k] !== undefined) dup[k] = it[k]; });
            }
            items.splice(idx + 1, 0, dup);
        },
        set(list) { items = list.filter(Boolean); },
        // Garantit que chaque dossier en file a un fichier pré-tiré (_picked).
        ensurePicks() {
            items.forEach(it => {
                if (it._isFolder && it._files?.length && !it._picked) it._picked = pickFrom(it);
            });
        },
        // Re-tire le fichier d'un dossier (utilisé pour rafraîchir manuellement).
        repick(folder) {
            if (folder && folder._isFolder) folder._picked = pickFrom(folder);
        },
        // Remplit les emplacements « fichier » par les fichiers re-déposés (même nom),
        // en conservant leur position et leurs points de mix. Renvoie les fichiers
        // restants (sans emplacement correspondant), à ajouter normalement.
        fillFilePlaceholders(files) {
            const remaining = [];
            files.forEach(f => {
                const idx = items.findIndex(it => it._placeholder && it._kind === "file" && it.name === f.name);
                if (idx >= 0) {
                    const ph = items[idx];
                    if (ph._mix) f._mix = ph._mix;
                    if (ph._dur && !f._dur) f._dur = ph._dur;
                    items[idx] = f;
                } else {
                    remaining.push(f);
                }
            });
            return remaining;
        },
        // Remplit un emplacement « dossier » (même nom) par le dossier re-déposé,
        // en réappliquant les points de mix mémorisés aux fichiers correspondants.
        fillFolderPlaceholder(folderItem) {
            const idx = items.findIndex(it => it._placeholder && it._kind === "folder" && it.name === folderItem.name);
            if (idx < 0) return false;
            const mixByName = items[idx]._mixByName || {};
            (folderItem._files || []).forEach(f => { if (mixByName[f.name]) f._mix = mixByName[f.name]; });
            items[idx] = folderItem;
            return true;
        },
        shuffle() {
            for (let i = items.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [items[i], items[j]] = [items[j], items[i]];
            }
        },
        setLoop(v) { loopMode = v; },
        isLoop() { return loopMode; }
    };
})();
