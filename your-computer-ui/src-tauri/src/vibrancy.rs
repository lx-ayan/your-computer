use tauri::window::Color;
use tauri::WebviewWindow;

#[cfg(not(windows))]
use tauri::window::{Effect, EffectState, EffectsBuilder};

/// macOS：set_effects（LiquidGlass + 兜底）
#[cfg(not(windows))]
fn glass_effects(color: Color) -> tauri::utils::config::WindowEffectsConfig {
    EffectsBuilder::new()
        .effect(Effect::LiquidGlassRegular)
        .effect(Effect::UnderWindowBackground)
        .effect(Effect::Acrylic)
        .radius(16.0)
        .state(EffectState::FollowsWindowActiveState)
        .interactive(true)
        .color(color)
        .build()
}

/// 直接 `apply_acrylic(&win, Some((r,g,b,a)))`，保证 Windows 着色生效。
#[tauri::command]
pub fn apply_window_acrylic(
    window: WebviewWindow,
    alpha: Option<u8>,
    r: Option<u8>,
    g: Option<u8>,
    b: Option<u8>,
) -> Result<(), String> {
    let a = alpha.unwrap_or(150).max(1);
    let tint = (
        r.unwrap_or(248),
        g.unwrap_or(248),
        b.unwrap_or(250),
        a,
    );

    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));

    #[cfg(windows)]
    {
        // 先清再设，避免旧效果挡住新色号
        let _ = window_vibrancy::clear_acrylic(&window);
        let _ = window_vibrancy::clear_blur(&window);
        window_vibrancy::apply_acrylic(&window, Some(tint))
            .map_err(|e| format!("apply_acrylic failed: {e}"))?;

        if let Ok(hwnd) = window.hwnd() {
            apply_rounded_corners(hwnd.0 as isize);
        }
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        let color = Color(tint.0, tint.1, tint.2, tint.3);
        window
            .set_effects(glass_effects(color))
            .map_err(|e| format!("set_effects failed: {e}"))?;
        Ok(())
    }
}

/// 主窗启动效果：亚克力磨砂，亮度交给前端白色半透明层
pub fn apply_main_window_effects(window: &WebviewWindow) {
    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
    #[cfg(windows)]
    {
        let _ = window_vibrancy::clear_acrylic(window);
        let _ = window_vibrancy::clear_blur(window);
        let _ = window_vibrancy::apply_acrylic(window, Some((255, 255, 255, 40)));
        if let Ok(hwnd) = window.hwnd() {
            apply_rounded_corners(hwnd.0 as isize);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window.set_effects(glass_effects(Color(255, 255, 255, 40)));
    }
}

#[cfg(windows)]
fn apply_rounded_corners(hwnd: isize) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: isize,
            attr: u32,
            value: *const c_void,
            size: u32,
        ) -> i32;
    }

    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_COLOR_NONE: u32 = 0xFFFFFFFE;

    unsafe {
        let round = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &round as *const u32 as *const c_void,
            4,
        );
        let none = DWMWA_COLOR_NONE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &none as *const u32 as *const c_void,
            4,
        );
    }
}
