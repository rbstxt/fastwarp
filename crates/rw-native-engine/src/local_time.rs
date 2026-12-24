//! The calendar in the time zone of this computer.

pub struct LocalTime {
    pub year: i32,
    pub month: i32,
    pub day: i32,
    /// 0 is Sunday.
    pub weekday: i32,
    pub hour: i32,
    pub minute: i32,
    pub second: i32,
}

pub fn local(ms: f64) -> LocalTime {
    let seconds = (ms / 1000.0).floor() as libc::time_t;
    // SAFETY: both functions only write the struct they are given; all zero is a valid `tm`.
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        #[cfg(windows)]
        libc::localtime_s(&mut tm, &seconds);
        #[cfg(not(windows))]
        libc::localtime_r(&seconds, &mut tm);
        tm
    };
    LocalTime { year: tm.tm_year + 1900, month: tm.tm_mon + 1, day: tm.tm_mday, weekday: tm.tm_wday, hour: tm.tm_hour, minute: tm.tm_min, second: tm.tm_sec.min(59) }
}

#[cfg(test)]
mod tests {
    #[test]
    fn knows_the_calendar() {
        // Noon in UTC is the same day in nearly every zone.
        let t = super::local(1_709_208_000_000.0);
        assert_eq!((t.year, t.month), (2024, 2));
        assert_eq!((t.day - 29).abs(), 0);
        assert_eq!(t.weekday, 4);
    }
}
