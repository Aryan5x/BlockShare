"""Tests for storage node max_bytes limits, INSUFFICIENT_STORAGE status, visibility, and placement."""
import json
import os
import sys
import tempfile
import unittest
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from unittest.mock import patch

from django.test import TransactionTestCase, override_settings

from storage.controller import StorageController, sha256_hex
from storage.models import StorageNode as StorageNodeModel
from storage.monitor import check_nodes
from storage_node.__main__ import main as node_cli_main
from storage_node.client import NodeClient, NodeError
from storage_node.protocol import Status, sha256
from storage_node.store import ChunkStore, StorageFullError

from .cluster import CLUSTER_KEY, Cluster, free_port


class MaxBytesCliTests(unittest.TestCase):
    def run_cli(self, args, env):
        with patch.dict(os.environ, env, clear=False), patch.object(sys, "argv", ["storage_node", *args]), \
             patch("storage_node.__main__.StorageNode") as node, \
             patch("storage_node.__main__.asyncio.run", side_effect=lambda coro: coro.close()):
            node_cli_main()
        return node.call_args_list

    def test_env_max_bytes_reaches_single_node(self):
        calls = self.run_cli(["--cluster", "0"], {"NODE_MAX_BYTES": "4096"})
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].kwargs["max_bytes"], 4096)

    def test_flag_overrides_env_for_cluster(self):
        calls = self.run_cli(["--cluster", "3", "--max-bytes", "8192"], {"NODE_MAX_BYTES": "4096"})
        self.assertEqual(len(calls), 3)
        for call in calls:
            self.assertEqual(call.kwargs["max_bytes"], 8192)

    def test_negative_max_bytes_rejected(self):
        with patch.object(sys, "argv", ["storage_node", "--max-bytes", "-1"]):
            with self.assertRaises(SystemExit):
                node_cli_main()


class ChunkStoreLimitTests(unittest.TestCase):
    def test_rejects_over_limit_and_allows_idempotent_reput(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ChunkStore(tmp, max_bytes=10)
            k1 = sha256_hex(b"1234567890")
            k2 = sha256_hex(b"x")
            self.assertTrue(store.put(k1, b"1234567890"))
            self.assertTrue(store.is_full)
            self.assertEqual(store.free_bytes, 0)

            with self.assertRaises(StorageFullError):
                store.put(k2, b"x")
            self.assertEqual(store.bytes_used, 10)
            self.assertEqual(store.count, 1)

            # Re-storing an existing chunk remains idempotent when full.
            self.assertFalse(store.put(k1, b"1234567890"))
            self.assertEqual(store.bytes_used, 10)

    def test_concurrent_puts_respect_max_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ChunkStore(tmp, max_bytes=1000)
            chunks = [(sha256_hex(f"chunk-{i}".encode().ljust(400, b"a")),
                       f"chunk-{i}".encode().ljust(400, b"a")) for i in range(6)]

            def attempt(item):
                key, data = item
                try:
                    return store.put(key, data)
                except StorageFullError:
                    return "full"

            with ThreadPoolExecutor(max_workers=6) as pool:
                outcomes = list(pool.map(attempt, chunks))

            self.assertLessEqual(store.bytes_used, 1000)
            self.assertEqual(store.count, 2)
            self.assertEqual(outcomes.count(True), 2)
            self.assertEqual(outcomes.count("full"), 4)


class ClusterMaxBytesTests(unittest.TestCase):
    def test_node_rejects_when_full_allows_existing_and_reports_forwarding_failure(self):
        cluster = Cluster(2, max_bytes=20).start()
        try:
            n0, n1 = cluster.nodes[0], cluster.nodes[1]
            c0 = NodeClient(n0.tcp_endpoint, CLUSTER_KEY, timeout=5)

            existing = b"a" * 20
            res = c0.put(existing)
            self.assertEqual(res["stored_on"], ["node-a"])
            self.assertTrue(res["created"])

            # Idempotent re-put succeeds even at capacity.
            res_dup = c0.put(existing)
            self.assertFalse(res_dup["created"])

            # New chunk exceeding max_bytes is rejected with INSUFFICIENT_STORAGE.
            extra = b"b" * 5
            with self.assertRaises(NodeError) as ctx:
                c0.put(extra)
            self.assertEqual(ctx.exception.status, Status.INSUFFICIENT_STORAGE)

            # Pipeline forwarding treats full downstream node as a failed hop.
            c1 = NodeClient(n1.tcp_endpoint, CLUSTER_KEY, timeout=5)
            fwd = c1.put(extra, forward_to=[n0.tcp_endpoint])
            self.assertEqual(fwd["stored_on"], ["node-b"])
            self.assertTrue(fwd["failed"])
            self.assertIn("INSUFFICIENT_STORAGE", fwd["failed"][0]["error"])

            bsp_stats = c0.stats()
            self.assertEqual(bsp_stats["max_bytes"], 20)
            self.assertEqual(bsp_stats["free_bytes"], 0)
            self.assertTrue(bsp_stats["full"])
        finally:
            cluster.stop()

    def test_http_stats_and_metrics_report_capacity(self):
        cluster = Cluster(1, http_port=free_port(), max_bytes=20).start()
        try:
            node = cluster.nodes[0]
            c0 = NodeClient(node.tcp_endpoint, CLUSTER_KEY, timeout=5)
            c0.put(b"a" * 12)

            base = f"http://127.0.0.1:{node.http_port}"
            with urllib.request.urlopen(base + "/stats", timeout=5) as resp:
                http_stats = json.load(resp)
            self.assertEqual(http_stats["max_bytes"], 20)
            self.assertEqual(http_stats["free_bytes"], 8)
            self.assertFalse(http_stats["full"])

            with urllib.request.urlopen(base + "/metrics", timeout=5) as resp:
                metrics_text = resp.read().decode()
            self.assertIn('blockshare_node_max_bytes{node="node-a"} 20', metrics_text)
            self.assertIn('blockshare_node_free_bytes{node="node-a"} 8', metrics_text)
        finally:
            cluster.stop()


@override_settings(CLUSTER_KEY=CLUSTER_KEY, TRANSFER_WORKERS=3)
class PlacementFallbackTests(TransactionTestCase):
    def setUp(self):
        self.cluster = Cluster(3).start()
        # Cap node-a directly at 10 bytes so it fills after one small chunk.
        self.cluster.nodes[0].store.max_bytes = 10
        for n in self.cluster.nodes:
            StorageNodeModel.objects.create(
                node_id=n.node_id,
                host="127.0.0.1",
                port=n.port,
                udp_port=n.udp_port,
                is_active=True,
                status=StorageNodeModel.STATUS_UP,
            )

    def tearDown(self):
        self.cluster.stop()

    def test_upload_reaches_r_replicas_when_one_node_reports_full(self):
        # Fill node-a directly and let monitor refresh DB capacity fields.
        NodeClient(self.cluster.nodes[0].tcp_endpoint, CLUSTER_KEY).put(b"x" * 10)
        check_nodes()
        full_model = StorageNodeModel.objects.get(node_id="node-a")
        self.assertTrue(full_model.is_full)
        self.assertEqual(full_model.free_bytes, 0)

        ctrl = StorageController(replication_factor=2)
        self.assertNotIn("node-a", [n.node_id for n in ctrl.writable_nodes()])
        result = ctrl.upload(BytesIO(b"hello-world-payload"))

        self.assertEqual(result.under_replicated, 0)
        self.assertEqual(len(result.chunks), 1)
        self.assertEqual(result.chunks[0].nodes, ["node-b", "node-c"])

    def test_upload_falls_back_on_runtime_insufficient_storage(self):
        # Fill node-a without polling monitor so DB still considers it writable.
        NodeClient(self.cluster.nodes[0].tcp_endpoint, CLUSTER_KEY).put(b"x" * 10)
        ctrl = StorageController(replication_factor=2)
        result = ctrl.upload(BytesIO(b"fallback-payload"))

        self.assertEqual(result.under_replicated, 0)
        self.assertEqual(set(result.chunks[0].nodes), {"node-b", "node-c"})
