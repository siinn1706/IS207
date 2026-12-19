"""
number_to_words_vi.py - Chuyển số thành chữ tiếng Việt

VD: 123000 -> "Một trăm hai mươi ba nghìn đồng"
"""

import math
import re

ONES = ['', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín']
TEENS = ['mười', 'mười một', 'mười hai', 'mười ba', 'mười bốn', 'mười lăm',
         'mười sáu', 'mười bảy', 'mười tám', 'mười chín']
TENS = ['', 'mười', 'hai mươi', 'ba mươi', 'bốn mươi', 'năm mươi',
        'sáu mươi', 'bảy mươi', 'tám mươi', 'chín mươi']
SCALES = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ', 'triệu tỷ']
MAX_SUPPORTED = 10 ** 18


def _convert_group(num: int, is_leading: bool = True) -> str:
    """Chuyển nhóm 3 chữ số thành chữ (giữ 'không trăm' / 'lẻ' cho nhóm không dẫn đầu)."""
    if num == 0:
        return ''

    hundred = num // 100
    remainder = num % 100
    ten = remainder // 10
    one = remainder % 10

    result = ''

    # Hàng trăm
    if hundred > 0:
        result += ONES[hundred] + ' trăm'
        if remainder > 0:
            result += ' '
    elif not is_leading and remainder > 0:
        result += 'không trăm '

    # Hàng chục và đơn vị
    if 10 <= remainder < 20:
        if remainder == 15:
            result += 'mười lăm'
        else:
            result += TEENS[remainder - 10]
    elif remainder >= 20:
        result += TENS[ten]
        if one > 0:
            result += ' '
            if one == 1 and ten > 1:
                result += 'mốt'  # 21, 31, 41...
            elif one == 5 and ten > 0:
                result += 'lăm'  # 25, 35, 45...
            else:
                result += ONES[one]
    elif 0 < remainder < 10:
        if hundred > 0 or not is_leading:
            result += 'lẻ ' + ONES[one]
        else:
            result += ONES[one]

    return result


def number_to_vietnamese_words(num: int) -> str:
    """
    Chuyển số nguyên thành chữ tiếng Việt

    Args:
        num: Số cần chuyển (-999,999,999,999,999,999 .. 999,999,999,999,999,999)

    Returns:
        Chuỗi số bằng chữ (chưa viết hoa chữ đầu)
    """
    num = int(num)
    if abs(num) >= MAX_SUPPORTED:
        raise ValueError("Number exceeds supported range")

    if num == 0:
        return 'không'

    if num < 0:
        return 'âm ' + number_to_vietnamese_words(-num)

    groups = []
    temp = num
    while temp > 0:
        groups.append(temp % 1000)
        temp //= 1000

    parts = []
    top_index = len(groups) - 1
    for i in range(top_index, -1, -1):
        group_value = groups[i]
        if group_value > 0:
            is_leading = i == top_index
            group_text = _convert_group(group_value, is_leading=is_leading)
            scale = SCALES[i] if i < len(SCALES) else ''
            parts.append(group_text + (' ' + scale if scale else ''))

    result = ' '.join(parts).strip()
    return re.sub(r'\s+', ' ', result)


def amount_to_vietnamese_words(
    amount: float,
    currency: str = 'đồng',
    capitalize: bool = True
) -> str:
    """
    Chuyển số tiền thành chữ tiếng Việt với đơn vị tiền tệ
    """
    if not math.isfinite(amount):
        raise ValueError("Amount must be finite")

    rounded = round(amount)
    if abs(rounded) >= MAX_SUPPORTED:
        raise ValueError("Amount exceeds supported range")

    int_amount = int(rounded)
    result = number_to_vietnamese_words(int_amount)

    if result == 'không':
        result = 'Không ' + currency
    else:
        result = result + ' ' + currency
        if int_amount >= 1000 and int_amount % 1000 == 0:
            result += ' chẵn'

    if capitalize and len(result) > 0:
        result = result[0].upper() + result[1:]

    return result
