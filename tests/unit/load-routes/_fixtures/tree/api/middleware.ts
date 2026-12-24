import { NextFunction, Request, Response } from 'express';

export default [
    (req: Request, res: Response, next: NextFunction) => {
        if (req.path.startsWith('/admin')) {
            res.status(403).json({ guard: 'api', path: req.path });
            return;
        }
        next();
    },
];
