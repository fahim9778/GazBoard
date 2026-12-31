package com.gazboard.app

import android.graphics.Bitmap
import android.os.SystemClock
import android.view.MotionEvent
import android.content.pm.ActivityInfo
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class InsetsTest {
  private fun js(scenario: ActivityScenario<MainActivity>, code: String): String {
    val result = CompletableFuture<String>()
    scenario.onActivity { it.web.evaluateJavascript(code) { value -> result.complete(value ?: "null") } }
    return result.get(10, TimeUnit.SECONDS)
  }
  private fun until(message: String, condition: () -> Boolean) {
    val start = System.currentTimeMillis()
    while (System.currentTimeMillis() - start < 30000) {
      if (condition()) return
      Thread.sleep(100)
    }
    fail(message)
  }
  /** What Android itself says, for a failure message: who has focus, and the editor's last words. */
  private fun shell(command: String): String {
    val pfd = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(command)
    return android.os.ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader().use { it.readText() }
  }
  private fun focusReport(scenario: ActivityScenario<MainActivity>): String {
    var activity = "gone"
    try {
      scenario.onActivity { a ->
        activity = "focus=${a.web.hasWindowFocus()} attached=${a.web.isAttachedToWindow} " +
          "inFrame=${a.web.parent === a.frame} finishing=${a.isFinishing} orientation=${a.resources.configuration.orientation}"
      }
    } catch (e: Throwable) { activity = "unreachable: $e" }
    val windows = try {
      // plain "dumpsys window": on newer Android the focus lines are no longer in the "windows" section
      shell("dumpsys window").lines().filter { "mCurrentFocus" in it || "mFocusedApp" in it || "mFocusedWindow" in it || "mTopFocusedDisplay" in it }
        .joinToString(" | ") { it.trim() }
    } catch (e: Throwable) { "dumpsys failed: $e" }
    val log = try {
      shell("logcat -d -t 600").lines().filter { line ->
        listOf("chromium", "AndroidRuntime", "Reopen", "renderer", "Render", "lowmemory", "ActivityManager: Process", "ANR", "FATAL", "crash", "Window focus")
          .any { line.contains(it, ignoreCase = true) }
      }.takeLast(40).joinToString("\n")
    } catch (e: Throwable) { "logcat failed: $e" }
    screenshot("android-focus-lost.png")
    return "activity: $activity; windows: $windows\nlog:\n$log"
  }
  /**
   * On a slow build machine the emulator's own home screen sometimes stops answering, and Android
   * puts its "isn't responding" question on top of GazBoard. That is about another app, so that app
   * is closed, which takes the question away. If it is ever about GazBoard, it stays, and the test fails.
   */
  private fun closeStuckNeighbour() {
    val asked = shell("dumpsys window").lines().firstOrNull { "mCurrentFocus" in it && "Application Not Responding: " in it } ?: return
    val app = asked.substringAfter("Application Not Responding: ").takeWhile { it.isLetterOrDigit() || it == '.' || it == '_' }
    val ours = InstrumentationRegistry.getInstrumentation().targetContext.packageName
    if (app.isNotEmpty() && app != ours) shell("am force-stop $app")
  }
  private fun ready(scenario: ActivityScenario<MainActivity>) {
    until("Editor did not load") { js(scenario, "!!window.app && !!document.getElementById('toolbar').children.length") == "true" }
    js(scenario, "app.commitTextEdit(); app.dismissOverlay(); app.panels.close(); app.setTool('pen');")
  }
  private fun keyboardVisible(scenario: ActivityScenario<MainActivity>): Boolean {
    var visible = false
    scenario.onActivity { visible = ViewCompat.getRootWindowInsets(it.frame)?.isVisible(WindowInsetsCompat.Type.ime()) == true }
    return visible
  }
  private fun screenshot(name: String) {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    instrumentation.uiAutomation.takeScreenshot()?.let { bitmap ->
      File(instrumentation.targetContext.getExternalFilesDir(null), name).outputStream().use {
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
      }
      bitmap.recycle()
    }
  }
  private fun layout(scenario: ActivityScenario<MainActivity>): JsonObject = Json.parseToJsonElement(js(scenario, """
    (() => {
      const bar = document.getElementById('toolbar');
      const stage = document.getElementById('stage').getBoundingClientRect();
      const b = bar.getBoundingClientRect();
      const style = getComputedStyle(document.getElementById('app'));
      return { gap: stage.bottom - b.bottom, bottom: innerHeight - stage.bottom,
        padding: parseFloat(style.paddingBottom), visibleHeight: visualViewport.height,
        height: innerHeight, phone: bar.classList.contains('phone'),
        expected: bar.classList.contains('phone') ? 10 : (matchMedia('(max-height: 620px)').matches ? 8 : 14),
        fits: b.left >= stage.left && b.right <= stage.right && b.height > 0 };
    })()
  """.trimIndent())).jsonObject
  private fun checkGap(data: JsonObject) {
    assertEquals("Toolbar must keep only its small design margin: $data",
      data.getValue("expected").jsonPrimitive.double, data.getValue("gap").jsonPrimitive.double, 1.0)
    assertTrue("Toolbar must fit inside the canvas: $data", data.getValue("fits").jsonPrimitive.boolean)
  }

  @Test fun nativePaddingDoesNotReachWebViewAgain() {
    ActivityScenario.launch(MainActivity::class.java).use { scenario ->
      ready(scenario)
      scenario.onActivity { activity ->
        val bars = WindowInsetsCompat.Type.systemBars()
        val cutout = WindowInsetsCompat.Type.displayCutout()
        val ime = WindowInsetsCompat.Type.ime()
        var received: WindowInsetsCompat? = null
        ViewCompat.setOnApplyWindowInsetsListener(activity.web) { _, insets -> received = insets; insets }
        try {
          // Gesture navigation, three-button navigation, landscape cutout,
          // keyboard opening and closing. Dimensions are native pixels here.
          for ((navigation, left, keyboard) in listOf(
            Triple(24, 0, 0), Triple(96, 0, 0), Triple(24, 80, 0),
            Triple(96, 0, 600), Triple(96, 0, 0)
          )) {
            val source = WindowInsetsCompat.Builder()
              .setInsets(bars, Insets.of(0, 64, 0, navigation))
              .setInsets(cutout, Insets.of(left, 0, 0, 0))
              .setInsets(ime, Insets.of(0, 0, 0, keyboard))
              .setVisible(bars, true).setVisible(ime, keyboard > 0).build()
            received = null
            ViewCompat.dispatchApplyWindowInsets(activity.frame, source)
            assertEquals(64, activity.frame.paddingTop)
            assertEquals(left, activity.frame.paddingLeft)
            assertEquals(maxOf(navigation, keyboard), activity.frame.paddingBottom)
            assertNotNull("Inset changes must still reach the WebView", received)
            assertEquals(Insets.NONE, received!!.getInsets(bars or cutout or ime))
            assertFalse("Do not block later keyboard updates with CONSUMED", received!!.isConsumed)
          }
        } finally {
          ViewCompat.setOnApplyWindowInsetsListener(activity.web, null)
          ViewCompat.requestApplyInsets(activity.frame)
        }
      }
    }
  }

  @Test fun toolbarReturnsToTheBottomAfterTheKeyboardCloses() {
    ActivityScenario.launch(MainActivity::class.java).use { scenario ->
      ready(scenario)
      until("Keyboard should start closed") { !keyboardVisible(scenario) }
      val before = layout(scenario)
      checkGap(before)
      assertEquals("Native padding already protects the page", 0.0, before.getValue("padding").jsonPrimitive.double, 1.0)
      screenshot("android-toolbar.png")
      try {
        until("Editor window did not gain focus") {
          var focused = false
          scenario.onActivity { focused = it.web.hasWindowFocus() }
          if (!focused) closeStuckNeighbour()
          focused
        }
      } catch (error: AssertionError) {
        // say who took the focus and whether the editor itself went away, so one run tells us why
        throw AssertionError(error.message + "; " + focusReport(scenario))
      }
      val target = Json.parseToJsonElement(js(scenario, """
        (() => { const r = document.getElementById('boardTitle').getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: innerWidth }; })()
      """.trimIndent())).jsonObject
      var x = 0f
      var y = 0f
      scenario.onActivity { activity ->
        val origin = IntArray(2)
        activity.web.getLocationOnScreen(origin)
        val scale = activity.web.width / target.getValue("width").jsonPrimitive.float
        x = origin[0] + target.getValue("x").jsonPrimitive.float * scale
        y = origin[1] + target.getValue("y").jsonPrimitive.float * scale
      }
      // A real tap establishes the WebView input connection. JS focus alone
      // can race IME startup, especially just after an orientation change.
      val down = SystemClock.uptimeMillis()
      for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
        val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0)
        InstrumentationRegistry.getInstrumentation().sendPointerSync(event)
        event.recycle()
      }
      until("Board title did not receive the tap") { js(scenario, "document.activeElement.id === 'boardTitle'") == "true" }
      scenario.onActivity { activity ->
        WindowCompat.getInsetsController(activity.window, activity.web).show(WindowInsetsCompat.Type.ime())
      }
      until("Keyboard did not open") { keyboardVisible(scenario) }
      until("Editor did not resize above the keyboard") {
        layout(scenario).getValue("height").jsonPrimitive.double < before.getValue("height").jsonPrimitive.double - 80
      }
      try {
        until("Zoom must stay compact and visible above the keyboard") { js(scenario, """
          (() => {
            const zoom = document.getElementById('zoombar');
            const box = zoom.getBoundingClientRect();
            return box.height > 0 && box.height < 70 && box.top >= 0 && box.bottom <= innerHeight;
          })()
        """.trimIndent()) == "true" }
      } catch (error: AssertionError) {
        throw AssertionError(error.message + "; " + js(scenario, """
          JSON.stringify({ viewport: [innerWidth, innerHeight], focus: document.activeElement.id,
            coarse: matchMedia('(pointer: coarse)').matches,
            zoom: document.getElementById('zoombar').getBoundingClientRect().toJSON() })
        """.trimIndent()))
      }
      js(scenario, "document.getElementById('boardTitle').blur();")
      scenario.onActivity { WindowCompat.getInsetsController(it.window, it.web).hide(WindowInsetsCompat.Type.ime()) }
      until("Keyboard did not close") { !keyboardVisible(scenario) }
      until("Editor retained keyboard space") {
        kotlin.math.abs(layout(scenario).getValue("height").jsonPrimitive.double - before.getValue("height").jsonPrimitive.double) < 1
      }
      val after = layout(scenario)
      checkGap(after)
      assertEquals(after.getValue("height").jsonPrimitive.double, after.getValue("visibleHeight").jsonPrimitive.double, 1.0)
      assertEquals(0.0, after.getValue("bottom").jsonPrimitive.double, 1.0)
      screenshot("android-toolbar-keyboard-closed.png")
    }
  }

  @Test fun landscapeKeepsZoomAboveThePens() {
    ActivityScenario.launch(MainActivity::class.java).use { scenario ->
      ready(scenario)
      scenario.onActivity { it.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
      until("Landscape viewport did not settle") { js(scenario, "innerWidth > innerHeight") == "true" }
      until("Zoom did not follow the toolbar") { js(scenario, """
        (() => {
          const bar = document.getElementById('toolbar').getBoundingClientRect();
          const zoom = document.getElementById('zoombar').getBoundingClientRect();
          return zoom.bottom <= bar.top && bar.top - zoom.bottom < 45;
        })()
      """.trimIndent()) == "true" }
      screenshot("android-toolbar-landscape.png")
    }
  }

  @Test fun webSafeAreaIsReservedOnceAroundTheStage() {
    ActivityScenario.launch(MainActivity::class.java).use { scenario ->
      ready(scenario)
      // Exercise the actual CSS in a real browser with nonzero web insets,
      // as a PWA has them. Android normally zeroes them before CSS sees them.
      js(scenario, """
        window.safeAreaTestReady = false;
        (async () => {
          const css = await (await fetch('./css/app.css')).text();
          const style = document.createElement('style');
          style.id = 'testSafeAreas';
          style.textContent = css.replace(/env\(safe-area-inset-(top|right|bottom|left), 0px\)/g,
            (_, edge) => ({ top: '24px', right: '16px', bottom: '48px', left: '16px' })[edge]);
          document.head.appendChild(style);
          window.safeAreaTestReady = true;
        })();
      """.trimIndent())
      try {
        until("Test safe areas did not load") { js(scenario, "window.safeAreaTestReady") == "true" }
        val data = layout(scenario)
        assertEquals(48.0, data.getValue("padding").jsonPrimitive.double, 1.0)
        assertEquals("Only the app frame reserves the inset", 48.0, data.getValue("bottom").jsonPrimitive.double, 1.0)
        checkGap(data)
      } finally { js(scenario, "document.getElementById('testSafeAreas')?.remove();") }
    }
  }
}
