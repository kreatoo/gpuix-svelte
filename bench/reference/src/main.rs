//! The fixture tree of bench/fixture.ts, drawn by a plain GPUI view from the styles the selectors resolved
//! to, hard-coded per state, and driven through the same steps as bench/svelte.ts. Prints one `BENCH` line
//! of JSON, then `MEMORY <pid>`, and quits once stdin closes or reads `quit`.
//!
//!   gpuix-bench-reference <resolved.json>

use std::cell::Cell;
use std::io::BufRead;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::{
    AnyElement, App, AsyncWindowContext, Bounds, Context, InputEvent, IntoElement, Modifiers, MouseMoveEvent, Rgba,
    ScrollDelta, ScrollWheelEvent, SharedString, TouchPhase, WeakEntity, Window, WindowBounds, WindowOptions, canvas,
    div, point, prelude::*, px, relative, size,
};
use serde_json::{Value, json};

#[derive(Clone, Copy)]
enum Len {
    Px(f32),
    Fraction(f32),
}

#[derive(Default)]
struct Style {
    flex: bool,
    column: Option<bool>,
    width: Option<Len>,
    height: Option<Len>,
    relative: bool,
    background: Option<Rgba>,
    color: Option<Rgba>,
    font_size: Option<f32>,
    grow: Option<f32>,
    scroll_y: bool,
    gap: Option<f32>,
    padding: [Option<f32>; 4],
    margin_top: Option<f32>,
    hover_background: Option<Rgba>,
}

struct Node {
    id: usize,
    style: Style,
    text: Option<SharedString>,
    children: Vec<Node>,
}

fn color(value: &Value) -> Option<Rgba> {
    let hex = value.as_str()?.strip_prefix('#')?;
    let n = u32::from_str_radix(hex, 16).ok()?;
    Some(gpui::rgb(n))
}

fn len(value: &Value) -> Option<Len> {
    if let Some(n) = value.as_f64() {
        return Some(Len::Px(n as f32));
    }
    let percent = value.as_str()?.strip_suffix('%')?.parse::<f32>().ok()?;
    Some(Len::Fraction(percent / 100.0))
}

fn style_of(value: &Value) -> Style {
    let num = |key: &str| value.get(key).and_then(Value::as_f64).map(|n| n as f32);
    Style {
        flex: value.get("display").and_then(Value::as_str) == Some("flex"),
        column: value.get("flexDirection").and_then(Value::as_str).map(|d| d == "column"),
        width: value.get("width").and_then(len),
        height: value.get("height").and_then(len),
        relative: value.get("position").and_then(Value::as_str) == Some("relative"),
        background: value.get("backgroundColor").and_then(color),
        color: value.get("color").and_then(color),
        font_size: num("fontSize"),
        grow: num("flexGrow"),
        scroll_y: value.get("overflowY").and_then(Value::as_str) == Some("scroll"),
        gap: num("gap"),
        padding: [num("paddingTop"), num("paddingRight"), num("paddingBottom"), num("paddingLeft")],
        margin_top: num("marginTop"),
        hover_background: value.get("hover").and_then(|h| h.get("backgroundColor")).and_then(color),
    }
}

fn node_of(value: &Value, next_id: &mut usize) -> Node {
    let id = *next_id;
    *next_id += 1;
    Node {
        id,
        style: style_of(&value["s"]),
        text: value.get("x").and_then(Value::as_str).map(|t| SharedString::from(t.to_string())),
        children: value
            .get("c")
            .and_then(Value::as_array)
            .map(|c| c.iter().map(|v| node_of(v, next_id)).collect())
            .unwrap_or_default(),
    }
}

fn build(node: &Node) -> AnyElement {
    // A text run: what the renderer creates for the string inside a `<text>`.
    if let Some(text) = &node.text {
        if node.children.is_empty() {
            return text.clone().into_any_element();
        }
    }
    let s = &node.style;
    let mut el = div();
    if s.flex {
        el = el.flex();
    }
    match s.column {
        Some(true) => el = el.flex_col(),
        Some(false) => el = el.flex_row(),
        None => {}
    }
    match s.width {
        Some(Len::Px(w)) => el = el.w(px(w)),
        Some(Len::Fraction(f)) => el = el.w(relative(f)),
        None => {}
    }
    match s.height {
        Some(Len::Px(h)) => el = el.h(px(h)),
        Some(Len::Fraction(f)) => el = el.h(relative(f)),
        None => {}
    }
    if s.relative {
        el = el.relative();
    }
    if let Some(bg) = s.background {
        el = el.bg(bg);
    }
    if let Some(c) = s.color {
        el = el.text_color(c);
    }
    if let Some(size) = s.font_size {
        el = el.text_size(px(size));
    }
    if let Some(grow) = s.grow {
        el = el.flex_grow(grow);
    }
    if let Some(gap) = s.gap {
        el = el.gap(px(gap));
    }
    let [t, r, b, l] = s.padding;
    if let Some(v) = t {
        el = el.pt(px(v));
    }
    if let Some(v) = r {
        el = el.pr(px(v));
    }
    if let Some(v) = b {
        el = el.pb(px(v));
    }
    if let Some(v) = l {
        el = el.pl(px(v));
    }
    if let Some(m) = s.margin_top {
        el = el.mt(px(m));
    }
    let children = node.children.iter().map(build);
    if s.scroll_y {
        return el.id(node.id).overflow_y_scroll().children(children).into_any_element();
    }
    if let Some(hover) = s.hover_background {
        // GPUI keeps an element's hover state, and redraws when the pointer enters or leaves it, only for an
        // element with an id, which is how @gpuix/native builds every element too.
        return el.id(node.id).hover(move |style| style.bg(hover)).children(children).into_any_element();
    }
    el.children(children).into_any_element()
}

/// What the view draws, and what the driver reads back from its paint.
struct Bench {
    states: Vec<Rc<Node>>,
    current: usize,
    /// When the last frame finished painting, and how many have.
    painted_at: Rc<Cell<Instant>>,
    painted: Rc<Cell<u64>>,
}

const BASE: usize = 0;
const DARK: usize = 1;
const LEAF: usize = 2;
const MARK: usize = 3;

impl Render for Bench {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let painted_at = self.painted_at.clone();
        let painted = self.painted.clone();
        div()
            .size_full()
            .child(build(&self.states[self.current]))
            // Painted last, so its time is the end of the frame's paint.
            .child(canvas(|_, _, _| (), move |_, _, _, _| {
                painted_at.set(Instant::now());
                painted.set(painted.get() + 1);
            }).absolute().size_0())
    }
}

/// The plan both sides follow; bench/svelte.ts holds the same numbers.
const SCROLL_STEPS: usize = 120;
const HOVER_STEPS: usize = 120;
const TOGGLES: usize = 30;
const FRAME_TIMEOUT: Duration = Duration::from_millis(250);

struct Driver {
    view: WeakEntity<Bench>,
    started: Instant,
    last_frames: u64,
    draw_ms: Vec<f64>,
}

impl Driver {
    async fn sleep(cx: &mut AsyncWindowContext, d: Duration) {
        cx.background_executor().timer(d).await;
    }

    fn painted(&self, cx: &mut AsyncWindowContext) -> u64 {
        self.view.update(cx, |view, _| view.painted.get()).unwrap_or(0)
    }

    /// Waits for the next painted frame after `count`, and samples its draw time as the overlay recorded it.
    async fn frame_after(&mut self, count: u64, cx: &mut AsyncWindowContext) -> Option<Instant> {
        let deadline = Instant::now() + FRAME_TIMEOUT;
        while Instant::now() < deadline {
            if self.painted(cx) > count {
                // The overlay records the draw once it ends, right after the paint.
                Self::sleep(cx, Duration::from_millis(1)).await;
                self.sample(cx);
                return self.view.update(cx, |view, _| view.painted_at.get()).ok();
            }
            Self::sleep(cx, Duration::from_millis(1)).await;
        }
        None
    }

    fn sample(&mut self, cx: &mut AsyncWindowContext) {
        let stats = cx.update(|window, _| window.debug_frame_overlay_stats()).ok();
        if let Some(stats) = stats {
            if stats.frames == self.last_frames + 1 {
                if let Some(ms) = stats.current_ms {
                    self.draw_ms.push(ms as f64);
                }
            }
            self.last_frames = stats.frames;
        }
    }

    fn take_draws(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.draw_ms)
    }

    fn dispatch(cx: &mut AsyncWindowContext, input: impl InputEvent) {
        cx.update(|window, cx| {
            window.dispatch_event(input.to_platform_input(), cx);
        })
        .ok();
    }

    async fn swap(&mut self, state: usize, cx: &mut AsyncWindowContext) -> Option<f64> {
        let count = self.painted(cx);
        let t0 = Instant::now();
        self.view
            .update(cx, |view, cx| {
                view.current = state;
                cx.notify();
            })
            .ok();
        let t1 = self.frame_after(count, cx).await?;
        Some(t1.saturating_duration_since(t0).as_secs_f64() * 1000.0)
    }
}

/// Cells whose `:hover` rule changes their background, among the rows on screen, as bench/svelte.ts picks them.
fn hover_points() -> Vec<(f64, f64)> {
    let mut points = Vec::new();
    for i in 0..30usize {
        for j in 0..19usize {
            if ((i * 19 + j) % 250) % 5 == 0 {
                points.push((8.0 + j as f64 * 44.0 + 20.0, i as f64 * 20.0 + 10.0));
            }
        }
    }
    points
}

fn main() {
    let started = Instant::now();
    let path = std::env::args().nth(1).expect("usage: gpuix-bench-reference <resolved.json>");
    let resolved: Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("read resolved.json")).expect("parse resolved.json");
    let mut next_id = 0;
    let states: Vec<Rc<Node>> = ["base", "dark", "leaf", "mark"]
        .iter()
        .map(|name| Rc::new(node_of(&resolved["states"][*name], &mut next_id)))
        .collect();
    // The tree is in memory before the window opens, as the JS side's component is compiled before render().
    let open_at = Instant::now();

    gpui_platform::application().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(900.0), px(700.0)), cx);
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    titlebar: Some(gpui::TitlebarOptions { title: Some("bench".into()), ..Default::default() }),
                    ..Default::default()
                },
                |_, cx| {
                    cx.new(|_| Bench {
                        states,
                        current: BASE,
                        painted_at: Rc::new(Cell::new(Instant::now())),
                        painted: Rc::new(Cell::new(0)),
                    })
                },
            )
            .expect("open window");
        cx.activate(true);

        window
            .update(cx, |_, window, cx| {
                cx.spawn_in(window, async move |view, cx| {
                    let mut d = Driver { view, started, last_frames: 0, draw_ms: Vec::new() };
                    // First paint: from opening the window to the end of the first frame's paint.
                    let first = d.frame_after(0, cx).await.expect("a first frame");
                    let first_paint_ms = first.saturating_duration_since(open_at).as_secs_f64() * 1000.0;
                    let startup_ms = open_at.saturating_duration_since(d.started).as_secs_f64() * 1000.0;
                    Driver::sleep(cx, Duration::from_millis(500)).await;
                    d.sample(cx);
                    d.take_draws();

                    // Idle: nothing changes, so nothing should draw.
                    let idle_from = d.painted(cx);
                    Driver::sleep(cx, Duration::from_millis(1000)).await;
                    let idle_frames = d.painted(cx) - idle_from;
                    d.sample(cx);
                    d.take_draws();

                    // Scroll the list down and back.
                    let mut scroll_missed = 0;
                    for step in 0..SCROLL_STEPS {
                        let count = d.painted(cx);
                        let dy = if step < SCROLL_STEPS / 2 { -20.0 } else { 20.0 };
                        Driver::dispatch(cx, ScrollWheelEvent {
                            position: point(px(450.0), px(350.0)),
                            delta: ScrollDelta::Pixels(point(px(0.0), px(dy))),
                            modifiers: Modifiers::default(),
                            touch_phase: TouchPhase::Moved,
                        });
                        if d.frame_after(count, cx).await.is_none() {
                            scroll_missed += 1;
                        }
                    }
                    let scroll = d.take_draws();

                    // Hover from one cell with a :hover rule to the next.
                    let points = hover_points();
                    let mut hover_missed = 0;
                    for step in 0..HOVER_STEPS {
                        let count = d.painted(cx);
                        let (x, y) = points[step % points.len()];
                        Driver::dispatch(cx, MouseMoveEvent {
                            position: point(px(x as f32), px(y as f32)),
                            pressed_button: None,
                            modifiers: Modifiers::default(),
                        });
                        if d.frame_after(count, cx).await.is_none() {
                            hover_missed += 1;
                        }
                    }
                    let hover = d.take_draws();
                    // Off the cells, so the restyles below draw no hover.
                    Driver::dispatch(cx, MouseMoveEvent {
                        position: point(px(899.0), px(699.0)),
                        pressed_button: None,
                        modifiers: Modifiers::default(),
                    });
                    Driver::sleep(cx, Duration::from_millis(100)).await;
                    d.sample(cx);
                    d.take_draws();

                    let mut restyle = serde_json::Map::new();
                    for (name, state) in [("root", DARK), ("leaf", LEAF), ("sibling", MARK)] {
                        let mut ms = Vec::new();
                        for toggle in 0..TOGGLES {
                            let target = if toggle % 2 == 0 { state } else { BASE };
                            if let Some(t) = d.swap(target, cx).await {
                                ms.push(t);
                            }
                            Driver::sleep(cx, Duration::from_millis(20)).await;
                        }
                        let draws = d.take_draws();
                        restyle.insert(name.into(), json!({ "change_to_paint_ms": ms, "draw_ms": draws }));
                    }

                    let result = json!({
                        "side": "reference",
                        "startup_ms": startup_ms,
                        "first_paint_ms": first_paint_ms,
                        "idle": { "frames": idle_frames },
                        "scroll": { "draw_ms": scroll, "missed": scroll_missed },
                        "hover": { "draw_ms": hover, "missed": hover_missed },
                        "restyle": restyle,
                    });
                    println!("BENCH {result}");
                    println!("MEMORY {}", std::process::id());

                    // Held open for the memory probe; stdin closing or `quit` ends it.
                    let (tx, rx) = std::sync::mpsc::channel::<()>();
                    std::thread::spawn(move || {
                        let stdin = std::io::stdin();
                        for line in stdin.lock().lines() {
                            match line {
                                Ok(l) if l.trim() == "quit" => break,
                                Ok(_) => continue,
                                Err(_) => break,
                            }
                        }
                        tx.send(()).ok();
                    });
                    loop {
                        if rx.try_recv().is_ok() {
                            break;
                        }
                        Driver::sleep(cx, Duration::from_millis(50)).await;
                    }
                    cx.update(|_, cx| cx.quit()).ok();
                })
                .detach();
            })
            .ok();
    });
}
