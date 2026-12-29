from decimal import Decimal
from tkinter import messagebox, ttk

from .trading import price_value


class PriceSpinbox(ttk.Spinbox):
    def __init__(self, parent, *, textvariable, signed=False, width=12):
        self.variable = textvariable
        self.minimum = Decimal("-1000000000") if signed else Decimal(0)
        self.maximum = Decimal("1000000000")
        super().__init__(parent, textvariable=textvariable, width=width,
                         from_=str(self.minimum), to=str(self.maximum), increment="0.01", wrap=False)
        self.bind("<<Increment>>", lambda event: self._step(Decimal("0.01")))
        self.bind("<<Decrement>>", lambda event: self._step(Decimal("-0.01")))

    def _step(self, increment):
        if self.instate(("disabled",)) or self.instate(("readonly",)):
            return "break"
        try:
            current = price_value(self.variable.get())
            if current < self.minimum:
                raise ValueError("This limit must be zero or positive.")
        except ValueError as exc:
            # Stop held-arrow repetition before opening a modal error.
            self.event_generate("<ButtonRelease-1>")
            messagebox.showerror("Cannot adjust limit price",
                                 f"{exc}\nEnter a valid price before using the arrows.",
                                 parent=self.winfo_toplevel())
            return "break"
        value = min(self.maximum, max(self.minimum, current + increment))
        if value != current:
            self.variable.set(format(value, "f"))
        self.selection_range(0, "end")
        self.icursor("end")
        return "break"
