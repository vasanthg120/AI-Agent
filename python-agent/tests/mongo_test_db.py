"""A real MongoDB database for one test, dropped when it ends.

TEST_MONGODB_URI (default mongodb://localhost:27017). Without a reachable server
the decorated tests are skipped — reported as skipped, never as passed."""

import os
import unittest
import uuid

from pymongo import MongoClient
from pymongo.errors import PyMongoError

URI = os.environ.get("TEST_MONGODB_URI", "mongodb://localhost:27017")


def _reachable() -> bool:
    client = MongoClient(URI, serverSelectionTimeoutMS=1500)
    try:
        client.admin.command("ping")
        return True
    except PyMongoError:
        return False
    finally:
        client.close()


requires_mongo = unittest.skipUnless(_reachable(), f"no MongoDB at {URI}")


def throwaway_db(test: unittest.TestCase):
    client = MongoClient(URI, serverSelectionTimeoutMS=3000, tz_aware=True)
    name = f"haive_test_{uuid.uuid4().hex[:12]}"
    test.addCleanup(client.close)
    test.addCleanup(client.drop_database, name)
    return client[name]
