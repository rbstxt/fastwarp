function prime (r) {
    r.rt_init();
    const one = 0x3ff0000000000000n;
    const l = r.rt_alloc(16);
    const t = r.rt_alloc(272);
    const value = r.rt_join(one, 0x400921fb54442d18n);
    r.rt_num(value);
    r.rt_eq(value, one);
    r.rt_list_push(l, value);
    r.rt_list_push(l, one);
    r.rt_list_get(l, one);
    r.rt_list_string(l);
    r.rt_pen_color(t, one);
    r.rt_pen_down(t);
    r.rt_goto(t, 10, 20);
    r.rt_pen_up(t);
    r.rt_cmd_reset();
    r.rt_gc_maybe();
}
