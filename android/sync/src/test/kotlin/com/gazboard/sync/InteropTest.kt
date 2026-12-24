package com.gazboard.sync

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.*
import kotlin.test.*

private class Desktop : AutoCloseable {
  private val process = ProcessBuilder("node", "test/android-peer.js").redirectError(ProcessBuilder.Redirect.INHERIT).start()
  private val input = process.inputStream.bufferedReader()
  private val output = process.outputStream.bufferedWriter()
  private var sequence = 0
  fun call(method: String, args: Any? = null): JsonElement {
    output.write(json("id" to ++sequence, "method" to method, "args" to args).toString() + "\n"); output.flush()
    val response = parse(input.readLine() ?: error("Desktop process exited")).obj()
    if (response["error"] != null) error(response.str("error"))
    return response["result"] ?: JsonNull
  }
  override fun close() { runCatching { output.close() }; process.destroyForcibly() }
}
private class MemoryPairs : PairedStore {
  private val records = ConcurrentHashMap<String, JsonObject>()
  override fun get(id: String) = records[id]
  override fun set(id: String, record: JsonObject) { records[id] = record }
  override fun remove(id: String) { records.remove(id) }
  override fun all() = records.values.toList()
}

class InteropTest {
  @Test fun `X25519 HKDF HMAC and AES GCM agree byte for byte with Node`() {
    Desktop().use { desktop ->
      val them = desktop.call("keys").obj()
      val keys = Protocol.keys()
      val us = json("deviceId" to Protocol.deviceId(), "publicKey" to keys.publicKey)
      val key = Protocol.deriveKey(keys, them.str("publicKey"), us, them)
      val plain = "Lesson বাংলা 🖊️\nA/B\u0000".toByteArray()
      val aad = json("from" to us.str("deviceId"), "kind" to "board", "v" to 1, "port" to 53318, "name" to "বাংলা 🖊️ / \n")
      val sealed = Protocol.seal(key, aad, plain)
      val reply = desktop.call("proof", json("us" to them, "them" to us, "code" to " abcd-2345 ",
        "envelope" to sealed, "plain" to Protocol.b64(plain))).obj()
      assertEquals(Protocol.b64(key), reply.str("key"))
      assertEquals(Protocol.confirmation("ABCD2345", us, them, "responder"), reply.str("proof"))
      assertEquals(Protocol.fingerprint(key), reply.str("fingerprint"))
      assertEquals(Protocol.b64(plain), reply.str("opened"))
      assertContentEquals(plain, Protocol.open(key, reply["sealed"]!!.obj()))
      assertNull(Protocol.open(key, sealed.with("aad" to aad.with("name" to "changed"))))
      assertNull(Protocol.open(key, sealed.with("tag" to Protocol.b64(ByteArray(16)))))
      assertNull(Protocol.open(key, sealed.with("v" to 2)))
      assertNull(Protocol.open(Protocol.bytes(32), sealed))
    }
  }
  @Test fun `Android initiates pairing and exchanges image boards with desktop`() {
    val incoming = mutableListOf<JsonObject>()
    val pairs = MemoryPairs()
    LanNode(Protocol.deviceId(), "Android", pairs, { board, _ -> incoming.add(board); "saved" }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0).use { android ->
      Desktop().use { desktop ->
        android.start()
        val peer = desktop.call("start").obj()
        val room = desktop.call("pairing", json("remember" to true)).obj()
        val paired = android.pairWith(peer, room.str("code"))
        assertTrue(paired.bool("remember"))
        assertTrue(android.stillPaired(peer) == true)
        val board = json("id" to "lesson-1", "name" to "বাংলা lesson", "schema" to 2,
          "objects" to listOf(json("id" to "image-1", "type" to "image", "src" to "data:image/png;base64," + Protocol.b64(Protocol.bytes(2 * 1024 * 1024)))))
        val progress = mutableListOf<Int>()
        assertTrue(android.send(peer, board) { sent, _ -> progress.add(sent) }.bool("accepted"))
        assertTrue(progress.size > 0)
        assertEquals(board, desktop.call("incoming").jsonArray[0].obj()["board"])
        val target = json("deviceId" to android.deviceId, "address" to "127.0.0.1", "port" to android.port)
        assertTrue(desktop.call("send", json("peer" to target, "board" to board)).obj().bool("accepted"))
        assertEquals(board, incoming.single())
        desktop.call("decline")
        assertFalse(android.send(peer, board).bool("accepted"))
        assertTrue(android.unpair(peer.str("deviceId")))
        assertEquals(0, desktop.call("devices").jsonArray.size)
        assertFalse(android.stillPaired(peer) == true)
      }
    }
  }
  @Test fun `Writing together asks and answers both ways between Android and desktop`() {
    val asked = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
    LanNode(Protocol.deviceId(), "Android", MemoryPairs(), { _, _ -> null }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0,
      onLive = { message, from ->
        asked.add(from)
        if (message.str("k") == "silent") null else { Thread.sleep(message.long("hold")); json("echo" to message) }
      }).use { android ->
      Desktop().use { desktop ->
        android.start()
        val peer = desktop.call("start").obj()
        android.pairWith(peer, desktop.call("pairing", json("remember" to true)).obj().str("code"))
        val target = json("deviceId" to android.deviceId, "address" to "127.0.0.1", "port" to android.port)
        val stroke = json("k" to "push", "text" to "রেখা 🖊️ \n/\u0000", "x" to 12.25, "n" to JsonNull)
        val out = android.live(peer, stroke)
        assertEquals(stroke, out["echo"], "what the desktop heard from Android: $out")
        assertEquals("Android", out["from"]!!.obj().str("name"), "who the desktop thought it was: $out")
        val back = desktop.call("live", json("peer" to target, "message" to stroke)).obj()
        assertEquals(stroke, back["reply"]?.obj()?.get("echo"), "what Android heard from the desktop: $back")
        assertEquals("Desktop বাংলা 🖊️", asked.last().str("name"), "who Android thought it was: $asked")
        // a picture goes each way, far past the 64 KB an ordinary answer may be
        val picture = json("k" to "push", "src" to Protocol.b64(Protocol.bytes(2 * 1024 * 1024)))
        assertEquals(picture, android.live(peer, picture)["echo"], "a 2 MB answer from the desktop did not come back whole")
        val pictureBack = desktop.call("live", json("peer" to target, "message" to picture)).obj()
        assertEquals(picture, pictureBack["reply"]?.obj()?.get("echo"), "a 2 MB answer from Android did not come back whole: ${pictureBack["error"]}")
        // one question held open does not keep others waiting
        val held = CompletableFuture.supplyAsync { android.live(peer, json("k" to "pull", "hold" to 1500)) }
        val t0 = System.currentTimeMillis()
        android.live(peer, stroke)
        val took = System.currentTimeMillis() - t0
        assertTrue(took < 1000 && !held.isDone, "a stroke sent while a question was held took $took ms (held already answered: ${held.isDone})")
        held.get()
        // nobody at the screen: not now, and worth asking again
        val quiet = desktop.call("live", json("peer" to target, "message" to json("k" to "silent"))).obj()
        assertTrue(quiet["error"] != null && quiet["final"] is JsonNull, "a phone that cannot answer just now told the desktop: $quiet")
        val e = assertFails { android.live(peer, json("k" to "silent")) }
        assertFalse(e is LanNode.LiveError, "a desktop that cannot answer just now looked final to Android: $e")
        // forgotten: said, and final
        desktop.call("endSession"); desktop.call("unpair", android.deviceId)
        val gone = assertFailsWith<LanNode.LiveError>("a device that has been forgotten was still answered") { android.live(peer, stroke) }
        assertEquals("unpaired", gone.final, "why: ${gone.message}")
      }
    }
  }
  @Test fun `A live question recorded off the network is not answered twice`() {
    var answered = 0
    val pairs = MemoryPairs()
    LanNode(Protocol.deviceId(), "Android", pairs, { _, _ -> null }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0,
      onLive = { _, _ -> answered++; json("ok" to true) }).use { android ->
      android.start()
      val key = Protocol.bytes(32)
      pairs.set("them", json("deviceId" to "them", "name" to "Them", "key" to Protocol.b64(key), "remember" to true))
      fun ask(envelope: JsonObject) = LocalHttp.request("127.0.0.1", android.port, "/live", envelope).status
      val sealed = Protocol.seal(key, json("from" to "them", "kind" to "live", "v" to 1), "{}".toByteArray())
      val board = Protocol.seal(key, json("from" to "them", "kind" to "board", "v" to 1), "{}".toByteArray())
      val forged = Protocol.seal(Protocol.bytes(32), json("from" to "them", "kind" to "live", "v" to 1), "{}".toByteArray())
      val stranger = Protocol.seal(key, json("from" to "stranger", "kind" to "live", "v" to 1), "{}".toByteArray())
      assertEquals(listOf(200, 409, 401, 401, 401), listOf(sealed, sealed, board, forged, stranger).map(::ask),
        "the answers to: a real question, the same one again, a sealed board, a forgery, a stranger")
      assertEquals(1, answered, "times the page was asked")
    }
    LanNode(Protocol.deviceId(), "Older", pairs, { _, _ -> null }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0).use { older ->
      older.start()
      val envelope = Protocol.seal(Protocol.bytes(32), json("from" to "them", "kind" to "live", "v" to 1), "{}".toByteArray())
      assertEquals(404, LocalHttp.request("127.0.0.1", older.port, "/live", envelope).status, "a copy that cannot write together must look like an older one")
    }
  }
  @Test fun `Boards from several senders all arrive while the first question is still unanswered`() {
    // a phone at the front of a classroom: three students press Send at once
    val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
    val allThere = java.util.concurrent.CountDownLatch(3)
    val teacher = LanNode(Protocol.deviceId(), "Teacher", MemoryPairs(), { board, _ ->
      asked.add(board.str("name")); allThere.countDown()
      // nobody answers until every student's board has reached the phone
      if (allThere.await(20, java.util.concurrent.TimeUnit.SECONDS)) "saved" else null
    }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0)
    val students = (1..3).map { LanNode(Protocol.deviceId(), "Student $it", MemoryPairs(), { _, _ -> null }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0) }
    try {
      teacher.start(); students.forEach { it.start() }
      val target = json("deviceId" to teacher.deviceId, "address" to "127.0.0.1", "port" to teacher.port)
      students.forEach { student -> val room = teacher.beginPairing(); student.pairWith(target, room.str("code")) }
      val results = java.util.concurrent.ConcurrentHashMap<String, String>()
      val threads = students.mapIndexed { i, student -> Thread {
        results["Board ${i + 1}"] = runCatching { student.send(target, json("name" to "Board ${i + 1}", "objects" to listOf<JsonObject>())).str("outcome") }
          .getOrElse { "failed: " + it.message }
      }.apply { start() } }
      threads.forEach { it.join(30_000) }
      assertEquals(listOf("Board 1", "Board 2", "Board 3"), asked.sorted(),
        "boards that reached the phone: $asked; what each student saw: $results")
      assertEquals(mapOf("Board 1" to "saved", "Board 2" to "saved", "Board 3" to "saved"), results.toSortedMap(),
        "what each student saw: $results; boards that reached the phone: $asked")
      assertEquals(0L, teacher.waitingBytes(), "bytes still held after every question was answered: ${teacher.waitingBytes()}")
    } finally { students.forEach { it.close() }; teacher.close() }
  }
  @Test fun `A board with its linked boards inside arrives whole from the desktop`() {
    val incoming = mutableListOf<JsonObject>()
    LanNode(Protocol.deviceId(), "Android", MemoryPairs(), { board, _ -> incoming.add(board); "kept-both;linked=2" }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0).use { android ->
      Desktop().use { desktop ->
        android.start(); desktop.call("start")
        val room = android.beginPairing()
        val target = json("deviceId" to android.deviceId, "address" to "127.0.0.1", "port" to android.port)
        desktop.call("pair", json("peer" to target, "code" to room.str("code")))
        val picture = "data:image/png;base64," + Protocol.b64(Protocol.bytes(3 * 1024 * 1024))
        fun board(id: String) = json("id" to id, "name" to "ছড়ার ক্লাস $id", "objects" to listOf(json("id" to "$id-img", "type" to "image", "src" to picture)))
        val bundle = board("main").with("linkedBoards" to listOf(board("l1"), board("l2")))
        val reply = desktop.call("send", json("peer" to target, "board" to bundle)).obj()
        assertEquals("kept-both;linked=2", reply.str("outcome"), "the desktop was told: $reply")
        val got = incoming.singleOrNull()
        assertNotNull(got, "boards that reached Android: ${incoming.size}")
        assertEquals(bundle, got, "linked boards that came inside: ${(got["linkedBoards"] as? JsonArray)?.size}")
      }
    }
  }
  @Test fun `Desktop initiates pairing and temporary pairs end on both sides`() {
    val pairs = MemoryPairs()
    LanNode(Protocol.deviceId(), "Android", pairs, { _, _ -> "saved" }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0).use { android ->
      Desktop().use { desktop ->
        android.start()
        val peer = desktop.call("start").obj()
        val room = android.beginPairing()
        val target = json("deviceId" to android.deviceId, "address" to "127.0.0.1", "port" to android.port)
        desktop.call("pair", json("peer" to target, "code" to room.str("code")))
        assertTrue(android.stillPaired(peer) == true)
        assertFalse(pairs.all().single().bool("remember"))
        assertEquals(1, android.endSession())
        assertEquals(JsonPrimitive(false), desktop.call("stillPaired", target))
        assertEquals(0, desktop.call("devices").jsonArray.size)
      }
    }
  }
  @Test fun `Wrong codes are rejected and throttled without closing the room`() {
    LanNode(Protocol.deviceId(), "Android", MemoryPairs(), { _, _ -> null }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0).use { android ->
      Desktop().use { desktop ->
        android.start(); desktop.call("start")
        android.beginPairing()
        val peer = json("deviceId" to android.deviceId, "address" to "127.0.0.1", "port" to android.port)
        repeat(5) { assertFails { desktop.call("pair", json("peer" to peer, "code" to "ZZZZ-ZZZZ")) } }
        val error = assertFails { desktop.call("pair", json("peer" to peer, "code" to "ZZZZ-ZZZZ")) }
        assertTrue(error.message!!.contains("Too many"))
        assertTrue(android.pairedDevices().isEmpty())
      }
    }
  }
  @Test fun `Discovery keeps typed addresses and rejects invalid announcements`() {
    LanNode(Protocol.deviceId(), "Android", MemoryPairs(), { _, _ -> null }).use { android ->
      val message = json("t" to "gazboard", "v" to 1, "id" to "peer", "name" to "Desktop", "port" to 53318,
        "a" to listOf("192.168.1.9"))
      android.notePeer(message, "169.254.1.2")
      assertEquals("192.168.1.9", android.list()[0].obj().str("address"))
      android.notePeer(message, "192.168.1.10", true)
      android.notePeer(message, "192.168.1.9")
      assertEquals("192.168.1.10", android.list()[0].obj().str("address"))
      android.notePeer(message.with("v" to 99, "id" to "invalid"), "192.168.1.11")
      assertEquals(1, android.list().size)
      assertFalse(android.running)
    }
  }
  @Test fun `Unknown senders and oversized requests fail before body reads`() {
    LanNode(Protocol.deviceId(), "Android", MemoryPairs(), { _, _ -> fail("Unpaired board reached UI") }, host = "127.0.0.1", preferredPort = 0, discoveryPort = 0).use { android ->
      android.start()
      val envelope = Protocol.seal(Protocol.bytes(32), json("from" to "unknown", "kind" to "board", "v" to 1), "{}".toByteArray())
      assertEquals(401, LocalHttp.request("127.0.0.1", android.port, "/send", envelope).status)
      java.net.Socket("127.0.0.1", android.port).use { socket ->
        socket.soTimeout = 2000
        socket.getOutputStream().write("POST /send HTTP/1.1\r\nHost: localhost\r\nContent-Length: 999999999\r\n\r\n".toByteArray())
        assertTrue(socket.getInputStream().bufferedReader().readLine().contains("413"))
      }
    }
  }
}
