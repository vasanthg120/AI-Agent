"""The few MongoDB collection operations Phase 5 uses, in memory (not a test
module). Anything else raises, so a new query can't silently match wrongly.
The same tests also run against a real throwaway MongoDB (see phase5_harness).
"""

import copy
import threading

from pymongo.errors import DuplicateKeyError

_MISSING = object()


def _get(doc, path):
    for part in path.split("."):
        if not isinstance(doc, dict) or part not in doc:
            return _MISSING
        doc = doc[part]
    return doc


def _set(doc, path, value):
    *parents, last = path.split(".")
    for part in parents:
        if not isinstance(doc.get(part), dict):
            doc[part] = {}
        doc = doc[part]
    doc[last] = value


def _matches(doc, query):
    for key, expected in query.items():
        if key == "$or":
            if not any(_matches(doc, q) for q in expected):
                return False
            continue
        actual = _get(doc, key)
        if isinstance(expected, dict) and any(k.startswith("$") for k in expected):
            for operator, value in expected.items():
                if operator == "$in":
                    ok = actual is not _MISSING and actual in value
                elif operator == "$ne":
                    ok = actual is _MISSING or actual != value
                elif operator == "$lt":
                    ok = actual is not _MISSING and actual is not None and actual < value
                elif operator == "$gte":
                    ok = actual is not _MISSING and actual is not None and actual >= value
                else:
                    raise NotImplementedError(operator)
                if not ok:
                    return False
        elif actual is _MISSING:
            if expected is not None:
                return False
        elif actual != expected:
            return False
    return True


class _Result:
    def __init__(self, matched=0, deleted=0):
        self.matched_count, self.modified_count, self.deleted_count = matched, matched, deleted


class _Cursor:
    def __init__(self, docs):
        self._docs = docs

    def sort(self, key, direction):
        self._docs.sort(key=lambda d: _get(d, key), reverse=direction < 0)
        return self

    def limit(self, count):
        self._docs = self._docs[:count]
        return self

    def __iter__(self):
        return iter(self._docs)


class FakeCollection:
    def __init__(self):
        self._docs: dict = {}
        self._lock = threading.RLock()
        self._next = 0

    def insert_one(self, doc):
        with self._lock:
            doc = copy.deepcopy(doc)
            if "_id" not in doc:
                self._next += 1
                doc["_id"] = f"auto-{self._next}"
            if doc["_id"] in self._docs:
                raise DuplicateKeyError("duplicate _id")
            self._docs[doc["_id"]] = doc

    def _found(self, query):
        return [d for d in self._docs.values() if _matches(d, query)]

    def find_one(self, query, projection=None):
        with self._lock:
            found = self._found(query)
            return copy.deepcopy(found[0]) if found else None

    def find(self, query, projection=None):
        with self._lock:
            return _Cursor([copy.deepcopy(d) for d in self._found(query)])

    def count_documents(self, query):
        with self._lock:
            return len(self._found(query))

    def _apply(self, doc, update):
        for operator, changes in update.items():
            for path, value in changes.items():
                if operator == "$set":
                    _set(doc, path, copy.deepcopy(value))
                elif operator == "$inc":
                    current = _get(doc, path)
                    _set(doc, path, (0 if current is _MISSING else current) + value)
                elif operator == "$push":
                    current = _get(doc, path)
                    _set(doc, path, ([] if current is _MISSING else current) + [copy.deepcopy(value)])
                else:
                    raise NotImplementedError(operator)

    def update_one(self, query, update, upsert=False):
        with self._lock:
            found = self._found(query)
            if found:
                self._apply(found[0], update)
                return _Result(1)
            if upsert:
                doc = {k: v for k, v in query.items() if not k.startswith("$") and not isinstance(v, dict)}
                self._apply(doc, update)
                self.insert_one(doc)
            return _Result(0)

    def find_one_and_update(self, query, update, return_document=False):
        with self._lock:
            found = self._found(query)
            if not found:
                return None
            before = copy.deepcopy(found[0])
            self._apply(found[0], update)
            return copy.deepcopy(found[0]) if return_document else before

    def delete_many(self, query):
        with self._lock:
            ids = [d["_id"] for d in self._found(query)]
            for key in ids:
                del self._docs[key]
            return _Result(deleted=len(ids))

    def create_index(self, *args, **kwargs):
        return "index"


class FakeDatabase:
    def __init__(self):
        self._collections: dict[str, FakeCollection] = {}
        self._lock = threading.Lock()

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return self[name]

    def __getitem__(self, name):
        with self._lock:
            return self._collections.setdefault(name, FakeCollection())
