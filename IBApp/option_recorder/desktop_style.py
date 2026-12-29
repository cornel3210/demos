from tkinter import ttk


BACKGROUND = "#0b0d12"
PANEL = "#151922"
FOREGROUND = "#ffffff"
INPUT_BACKGROUND = "#ffffff"
INPUT_FOREGROUND = "#000000"


def trading_style(parent):
    style = ttk.Style(parent)
    if "Desk.tab" not in style.element_names():
        style.element_create("Desk.tab", "from", "clam", "tab")
        style.element_create("Desk.field", "from", "clam", "Combobox.field")
        style.element_create("Desk.heading", "from", "clam", "Treeheading.cell")
    if "Desk.treefield" not in style.element_names():
        style.element_create("Desk.treefield", "from", "clam", "Treeview.field")
    for kind in ("TFrame", "TPanedwindow", "TLabel", "TLabelframe", "TLabelframe.Label"):
        style.configure(f"Desk.{kind}", background=BACKGROUND, foreground=FOREGROUND)
    style.configure("Desk.TLabel", font=("Segoe UI", 9))
    style.configure("Desk.Title.TLabel", font=("Segoe UI", 10, "bold"), foreground=FOREGROUND)
    style.configure("Desk.TNotebook", background=BACKGROUND, borderwidth=0, tabmargins=0)
    style.layout("Desk.TNotebook.Tab", [("Desk.tab", {"sticky": "nswe", "children": [
        ("Notebook.padding", {"side": "top", "sticky": "nswe", "children": [
            ("Notebook.label", {"side": "top", "sticky": ""}),
        ]}),
    ]})])
    style.configure("Desk.TNotebook.Tab", background="#1b202a", foreground=FOREGROUND,
                    padding=(12, 4), bordercolor="#424b5b")
    style.map("Desk.TNotebook.Tab", background=[("selected", "#39475c")],
              foreground=[("selected", FOREGROUND), ("disabled", FOREGROUND)])
    for name, color in (("Desk.Treeview", "#10131a"), ("Desk.Puts.Treeview", "#15182e"),
                        ("Desk.Strikes.Treeview", "#30456a")):
        style.layout(name, [("Desk.treefield", {"sticky": "nswe", "border": "1", "children": [
            ("Treeview.padding", {"sticky": "nswe", "children": [
                ("Treeview.treearea", {"sticky": "nswe"}),
            ]}),
        ]})])
        style.configure(name, background=color, fieldbackground=color, foreground=FOREGROUND,
                        rowheight=22, borderwidth=0, bordercolor=color, lightcolor=color)
        style.map(name, background=[("selected", "#315e8b")], foreground=[("selected", "#ffffff")])
        style.layout(f"{name}.Heading", [("Desk.heading", {"sticky": "nswe", "children": [
            ("Treeheading.padding", {"sticky": "nswe", "children": [
                ("Treeheading.text", {"sticky": "we"}),
            ]}),
        ]})])
        style.configure(f"{name}.Heading", background=PANEL, foreground=FOREGROUND,
                        font=("Segoe UI", 9), relief="flat")
        style.map(f"{name}.Heading", background=[("active", "#2b3442")])
    style.configure("Desk.TButton", background="#2b3442", foreground=FOREGROUND, padding=(7, 3))
    style.layout("Desk.TButton", [("Button.padding", {"sticky": "nswe", "children": [
        ("Button.label", {"sticky": "nswe"}),
    ]})])
    style.map("Desk.TButton", background=[("active", "#40526c")],
              foreground=[("disabled", FOREGROUND)])
    style.configure("Desk.TCheckbutton", background=BACKGROUND, foreground=FOREGROUND)
    style.map("Desk.TCheckbutton", background=[("active", BACKGROUND), ("disabled", BACKGROUND)],
              foreground=[("disabled", FOREGROUND)])
    for kind in ("TEntry", "TCombobox", "TSpinbox"):
        style.configure(f"Desk.{kind}", fieldbackground=INPUT_BACKGROUND, foreground=INPUT_FOREGROUND,
                        insertcolor=INPUT_FOREGROUND, selectbackground="#315e8b", selectforeground=FOREGROUND)
        style.map(f"Desk.{kind}", fieldbackground=[("disabled", INPUT_BACKGROUND), ("readonly", INPUT_BACKGROUND)],
                  foreground=[("disabled", INPUT_FOREGROUND), ("readonly", INPUT_FOREGROUND)])
    style.configure("Desk.TCombobox", background=INPUT_BACKGROUND, arrowcolor=INPUT_FOREGROUND)
    style.configure("Desk.TSpinbox", background=INPUT_BACKGROUND, arrowcolor=INPUT_FOREGROUND)
    style.layout("Desk.TCombobox", [("Desk.field", {"sticky": "nswe", "children": [
        ("Combobox.downarrow", {"side": "right", "sticky": "ns"}),
        ("Combobox.padding", {"expand": "1", "sticky": "nswe", "children": [
            ("Combobox.textarea", {"sticky": "nswe"}),
        ]}),
    ]})])
    return style


def apply_trading_style(widget):
    kind = widget.winfo_class()
    if kind in ("TFrame", "TLabel", "TLabelframe", "TNotebook", "TPanedwindow",
                "Treeview", "TButton", "TCheckbutton", "TEntry", "TCombobox", "TSpinbox"):
        if not str(widget.cget("style")).startswith("Desk."):
            widget.configure(style=f"Desk.{kind}")
        if kind == "TCombobox":
            popup = widget.tk.call("ttk::combobox::PopdownWindow", str(widget))
            widget.tk.call(f"{popup}.f.l", "configure", "-background", INPUT_BACKGROUND,
                           "-foreground", INPUT_FOREGROUND, "-selectbackground", "#315e8b",
                           "-selectforeground", FOREGROUND)
    elif kind in ("Text", "Listbox"):
        widget.configure(background=INPUT_BACKGROUND if kind == "Listbox" else PANEL,
                         foreground=INPUT_FOREGROUND if kind == "Listbox" else FOREGROUND, selectbackground="#315e8b",
                         selectforeground="#ffffff", highlightthickness=0)
    elif kind in ("Canvas", "Toplevel"):
        widget.configure(background=BACKGROUND)
    for child in widget.winfo_children():
        apply_trading_style(child)
