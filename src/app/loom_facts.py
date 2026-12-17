import json, sys
from pathlib import Path
from loom.config import load_bundle
from loom.contracts.adapter import TriggerMode
from loom.delegated.context import push_adapter_for, run_root_for
from loom.storage import SqliteStorageBackend
from loom.storage.sqlite_backend import _resolve_db_path

def main(argv):
    cmd, path = argv[0], argv[1]
    bundle = load_bundle(path)
    if cmd == "discover":
        # What project discovery needs: the child bundles this one names (resolved beside it) and its model secret.
        base = Path(path).resolve().parent
        children = [str((base / c.bundle).resolve()) for c in bundle.agents.children.values()]
        print(json.dumps({"name": bundle.name, "children": children, "secret_ref": bundle.inference.secret_ref if bundle.inference else None}))
        return 0
    if cmd == "ensure-store":
        store = SqliteStorageBackend(bundle)
        store.close()
        print(json.dumps({"store": str(store.path)}))
        return 0
    push = [a.name for a in bundle.adapters if a.trigger.mode is TriggerMode.push]
    # create=False: where the store lives, without making it (ADR 0016: runs/<bundle> beside it).
    run_root = str(run_root_for(_resolve_db_path(bundle, None, create=False), bundle.name))
    print(json.dumps({"name": bundle.name, "push": push, "outbox": push_adapter_for(bundle), "run_root": run_root, "secret_ref": bundle.inference.secret_ref if bundle.inference else None}))
    return 0
sys.exit(main(sys.argv[1:]))
